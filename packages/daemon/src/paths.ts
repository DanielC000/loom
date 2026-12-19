import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveExecutable } from "./pty/resolve-bin.js";
import { CLAUDE_DOCTRINE_DIR } from "./pty/claude-dirname.js";
import type { SessionRole } from "@loom/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Expand a leading `~` in a USER-SUPPLIED host path (repoPath/vaultPath/referenceRepos entries,
 * obsidian.path, python.interpreterPath) to the current user's home directory — `~` is a SHELL
 * expansion, so it never reaches Node; a path typed into a form field or passed to an MCP tool arrives
 * literally, and `fs`/`isGitRepo` don't expand it either. Apply this at the input boundary, before any
 * existence/isGitRepo check, so the STORED path is already the expanded absolute one.
 *   - `"~"` alone → `os.homedir()`.
 *   - `"~/…"` or `"~\\…"` → `os.homedir()` joined with the rest.
 *   - `"~otheruser/…"` (another user's home) → left UNCHANGED — Node has no portable way to resolve an
 *     arbitrary user's home directory, unlike a shell.
 *   - anything else (no leading `~`) → left UNCHANGED.
 * Cross-platform: `os.homedir()` resolves on Windows too (harmless there — a Git-Bash user may still
 * type `~`), and `path.join` normalizes the separator for the current platform either way.
 */
export function expandTilde(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** All daemon-owned state lives under ~/.loom (overridable via LOOM_HOME). */
export const LOOM_HOME_RAW = process.env.LOOM_HOME || path.join(os.homedir(), ".loom");
/**
 * LOOM_HOME NORMALISED ONCE (lexical `path.resolve`: absolute, `.`/`..` folded, no trailing separator), so
 * the string carries no `..` and the kernel's physical resolution agrees with every `path.join` derived from
 * it — a `<x>/link/../.loom` spelling used to leave DB_PATH (lexical) and the Edit-deny / attachment / latch
 * roots (physical) naming different directories. NOT a canonicaliser: no realpath, no case-fold (identity
 * keys stay in `canonicalLoomHome`). Every ambiguity / real-home REFUSAL must keep reading
 * {@link LOOM_HOME_RAW}, never this: the check inspects the spelling this fold erases.
 */
export const LOOM_HOME = path.resolve(LOOM_HOME_RAW);
export const DB_PATH = path.join(LOOM_HOME, "loom.db");
/**
 * The daemon's own test directory (`packages/daemon/test/`), resolved from the built file's own
 * location — mirrors `scripts/test-daemon.mjs`'s own `TEST_DIR` derivation, so the two always agree.
 * Exported so `db.ts`'s prod-guard can tell "this process's entry script is a daemon test file" from
 * `process.argv[1]` alone, with NO dependence on any env var a test author might forget to set (see
 * that guard's own comment for why this matters — it's what turns the LOOM_TEST-gated check from
 * opt-in into something that holds even for a completely bare `node test/<file>.mjs` invocation).
 */
export const DAEMON_TEST_DIR = path.resolve(__dirname, "..", "test");
/**
 * The local 32-byte master key for the recoverable-secret envelope helper (`keys/envelope.ts`).
 * A recoverable OUTWARD credential — e.g. the companion bot token the daemon must DECRYPT to call
 * Telegram — is stored AES-256-GCM-encrypted at rest (in loom.db, which is backed up + syncable);
 * the ciphertext is useless without THIS separate local key file, which is NEVER backed up. Lazily
 * generated 0600 on first use (win32 mode is best-effort — confidentiality rests on the file living
 * under the user profile). NOT created in ensureDirs (lazy), so a daemon with no recoverable secret
 * never writes it. Resolve via LOOM_HOME here — never hard-code — and pass an override key path in tests.
 */
export const SECRET_KEY_PATH = path.join(LOOM_HOME, "secret.key");
/**
 * Card 9ccedbee — the LOOPBACK human-only-write guard secret (`gateway/loopback-secret.ts`). Loom's
 * default (no `remoteAccess`) daemon treats loopback as fully trusted with NO per-route auth at all
 * (see trust-tier.ts's own doc comment) — meaning any co-resident process that can open a TCP connection
 * to 127.0.0.1, including an agent session's own Bash tool, is exactly as privileged as the human at the
 * browser. This 256-bit hex secret is the credential that closes that gap: required (as `Authorization:
 * Bearer <secret>`) on every non-GET `/api/*` route AND the `/ws/term` upgrade, EVEN from loopback — see
 * the guard hook's own doc in gateway/server.ts for why it covers ALL writes rather than a Tier-0
 * subset. Lazily generated 0600 on first boot (same `wx`-exclusive-create pattern as SECRET_KEY_PATH
 * above, PLUS an explicit corrupt-file regenerate path — see that function's own comment), named
 * `*.key` to match SECRET_KEY_PATH's convention. In practice LOOM_HOME lives outside any project repo,
 * so this is rarely near a `.gitignore` at all; `ensureLoomHomeGitignore` below is defense-in-depth for
 * the rare case someone `git init`s their own home directory.
 */
export const LOOPBACK_SECRET_PATH = path.join(LOOM_HOME, "gateway-loopback.key");
export const SETTINGS_DIR = path.join(LOOM_HOME, "tmp", "settings");
export const LOGS_DIR = path.join(LOOM_HOME, "logs");
/**
 * The shared PARENT of every per-session scratch dir below — card 9775559c pulled this out as its own
 * constant (previously only `sessionScratchDir` inlined the join) so the boot GC sweep
 * (`sessions/scratch-gc.ts`) and `served_status`'s total-bytes reading can name the root without
 * re-deriving the same path string a second place.
 */
export const SCRATCH_ROOT_DIR = path.join(LOOM_HOME, "tmp", "scratch");
/**
 * A repo-EXTERNAL, per-session scratch directory under LOOM_HOME (sibling of the per-session settings
 * convention `tmp/settings/<id>.json`). It is the default output base for a browser session's
 * Playwright captures (`--output-dir`), so a `browser_take_screenshot` taken with NO explicit path can
 * NEVER land inside the project working tree — without it, the Playwright MCP defaults output to
 * `<cwd>/.playwright-mcp` and cwd IS the project repo root, a stray-PNG-commit footgun in a self-hosting
 * repo (a missed cleanup stages a verification screenshot). An explicit (absolute) caller path is
 * unaffected: playwright-core resolves an output filename with `path.resolve(outputDir, fileName)`, so an
 * absolute filename bypasses this base entirely. NOT created here (the Playwright MCP mkdir-recursive's it
 * lazily on first write) — a pure path derivation, safe on the synchronous spawn hot path.
 */
export function sessionScratchDir(sessionId: string): string {
  return path.join(SCRATCH_ROOT_DIR, sessionId);
}
/**
 * Per-worker git worktrees live OUTSIDE LOOM_HOME, as a sibling dir — never nested inside it. LOOM_HOME
 * can itself be a live git repo (the self-hosting setup), so nesting worktrees there let a worker's
 * relative `cd ..` + git op mutate the daemon home's own working tree — this actually happened once.
 * `path.dirname`/`path.basename` (not string concatenation) avoid a malformed path on a trailing separator.
 * @decision sha:a3f9f08b — this actually happened once; never nest worktrees back inside LOOM_HOME.
 */
export const WORKTREES_DIR = path.join(path.dirname(LOOM_HOME), `${path.basename(LOOM_HOME)}-worktrees`);
/**
 * Every project's Loom-owned, shared work dir root (replaces the ~110 ad hoc drive-root folders agents
 * had been creating). Default `<dirname(LOOM_HOME)>/<basename(LOOM_HOME)>-projects` (e.g.
 * `~/.loom-projects`); overridable via the human-set `LOOM_PROJECT_WORK_ROOT` env var. See
 * `projectWorkDir` below for the per-project path.
 *
 * @decision 5eace211 — never nest this root inside LOOM_HOME (a live-git-repo self-hosting LOOM_HOME
 * could be mutated by a stray `cd ..`), and never move `LOOM_PROJECT_WORK_ROOT` into
 * `PlatformConfig`/`resolveConfig` — it is a host filesystem root, human-only by construction.
 */
export const PROJECTS_WORK_ROOT = process.env.LOOM_PROJECT_WORK_ROOT || path.join(path.dirname(LOOM_HOME), `${path.basename(LOOM_HOME)}-projects`);

/**
 * One project's Loom-owned work dir (card 5eace211) — shared by every session/worker/worktree/gate of
 * that project, for test/build/cache/temp output that should survive a session and be shared across
 * siblings. Distinct from both {@link sessionScratchDir} (per-SESSION, reaped — never shared) and
 * {@link WORKTREES_DIR} (a git worktree, one per task, not a shared cache/build home). Keyed on the
 * project's own id — immutable and rename-safe, unlike its display name — mirroring how `WORKTREES_DIR`
 * paths are already keyed on `projectId` (`git/worktrees.ts`'s `worktreePath`).
 */
export function projectWorkDir(projectId: string): string {
  return path.join(PROJECTS_WORK_ROOT, projectId);
}

/** Matches a v4-ish UUID string shape — used as a REFUSAL predicate below, and (card 3b65028c) as the
 *  one shared "does this dir name look like a Loom-assigned project id at all" check — never for parsing.
 *  Exported so a second module never writes its own independently-drifting copy (same discipline as
 *  `isRegisteredRepoKeyName`, decision 98039b36). */
export const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * True iff `dir` is a single UUID-shaped path segment directly under `root` AND `projectId` is itself
 * UUID-shaped — the shared refusal predicate for a one-off, irreversible, per-project directory delete
 * keyed by `projectId` (card c2fc8d84, originally `deleteProjectWorkDir`-only, card 5eace211's own
 * Code Review MINOR 5). A traversal-shaped or otherwise non-UUID id resolves `dir` outside or deeper than
 * a direct child of `root` — refusing on BOTH checks (not just the relative-path shape) catches an id
 * that happens to produce a single-segment relative path without itself being the real UUID Loom assigns.
 *
 * @decision c2fc8d84 — every per-project directory-delete call site keyed by `projectId` must call this
 * before touching disk; do not re-derive the shape check per site (lesson 155).
 */
export function isSingleProjectSegmentUnderRoot(root: string, dir: string, projectId: string): boolean {
  const rel = path.relative(root, dir);
  const isSingleSegmentUnderRoot = rel.length > 0 && rel === path.basename(rel) && !rel.startsWith("..");
  return isSingleSegmentUnderRoot && UUID_SHAPE_RE.test(projectId);
}

/**
 * Human-legible marker written/refreshed inside {@link projectWorkDir} (card 5eace211) so the owner can
 * tell a hundred id-named dirs apart without a DB lookup. See `ensureProjectWorkDir`.
 */
export function projectWorkDirMarkerPath(projectId: string): string {
  return path.join(projectWorkDir(projectId), ".loom-project.json");
}

/**
 * Create (idempotent) a project's work dir and refresh its human-legible marker file. Best-effort — NEVER
 * throws, same contract as the scratch-dir eager-mkdir at the spawn hot path: a failure here must never
 * block a spawn. Called at every session spawn (see `pty/host.ts`'s `createPty`/`createCodexPty`) so the
 * marker stays current across a project rename, not just fresh at creation.
 *
 * `projectName` is OPTIONAL and deliberately non-destructive when absent: a caller that only has the id
 * (e.g. a gate call site, which never needs to touch the marker) still gets the mkdir, but the marker is
 * left untouched rather than overwritten with a null name — only a caller that actually resolved the
 * project's name may refresh it.
 */
export function ensureProjectWorkDir(projectId: string, projectName?: string): string {
  const dir = projectWorkDir(projectId);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (projectName) {
      const marker = { id: projectId, name: projectName, updatedAt: new Date().toISOString() };
      fs.writeFileSync(projectWorkDirMarkerPath(projectId), `${JSON.stringify(marker, null, 2)}\n`);
    }
  } catch { /* best-effort; never block spawn */ }
  return dir;
}

/**
 * `LOOM_PROJECT_WORK_DIR` (card 5eace211) — every session/gate's pointer to its PROJECT's shared work
 * dir. PURE (no disk I/O) — mirrors `pty/host.ts`'s `scratchDirEnv` exactly: the actual mkdir/marker-
 * refresh is a separate, explicit `ensureProjectWorkDir` call at the one spawn chokepoint that has a
 * resolvable project name; a gate call site (which never needs the marker) can read this env without
 * re-touching disk at all.
 */
export function projectWorkDirEnv(projectId: string): Record<string, string> {
  return { LOOM_PROJECT_WORK_DIR: projectWorkDir(projectId) };
}

/**
 * The daemon's own LOOM_HOME, stamped into every agent session's env (claude, codex, gate child) so a daemon
 * an agent launches is refused on a CUSTOM real home too (`boot-precheck.ts`, `DAEMON_HOME_STAMP_ENV` — the
 * name is duplicated here on purpose, paths.ts imports nothing from it; `boot-precheck-markers-emitted.mjs`
 * pins the two equal). PURE. @decision dcc09144
 */
export function daemonHomeEnv(): Record<string, string> {
  return { LOOM_DAEMON_HOME: LOOM_HOME };
}

/**
 * WARN-only ceiling, checked PER PROJECT (card 5eace211 Code Review — see Decision 6 in
 * `docs/decisions/5eace211-project-work-dir-sibling-root.md`): a root-WIDE sum against one shared
 * ceiling made the warning permanently true on any host with more than a handful of ordinary projects.
 * 50 GiB is a TUNABLE, not a derived constant — raise or lower it directly if it stops being the right
 * line; it is the number to defend or shrink going forward.
 */
export const PROJECT_WORK_DIR_WARN_BYTES = 50 * 1024 * 1024 * 1024;

/**
 * Shared bound for a ONE-OFF, human-triggered, single-project measurement (soft archive, all three
 * surfaces) — generous enough for a real build+cache population, bounded so a pathological directory
 * can't hang a human-watched REST/MCP response indefinitely.
 */
export const ARCHIVE_WORK_DIR_MEASURE_BOUNDS = { maxEntries: 200_000, maxMs: 3_000 };

/**
 * Total on-disk bytes under `dir`, ASYNC (via `fs.promises`, never blocks the event loop for the walk
 * itself) and BOUNDED by both an entry-count cap and a wall-clock cap (card 5eace211 Code Review — see
 * Decision 5 in `docs/decisions/5eace211-project-work-dir-sibling-root.md`). A walk that hits either cap
 * stops immediately and reports `truncated:true` alongside whatever partial sum it had — the partial
 * figure is real (every byte counted was genuinely on disk), just possibly incomplete; never silently
 * presented as a complete total. A symlink/junction is skipped (never followed — pnpm's own `.pnpm` store
 * uses them, and following one risks double-counting or an infinite cycle). Best-effort: an unreadable
 * file/dir contributes 0 rather than aborting the walk.
 */
export async function measureDirBytesBoundedAsync(
  dir: string,
  opts: { maxEntries: number; maxMs: number },
): Promise<{ bytes: number; truncated: boolean }> {
  const deadline = Date.now() + opts.maxMs;
  let bytes = 0;
  let entries = 0;
  let truncated = false;

  async function walk(d: string): Promise<void> {
    if (truncated) return;
    let list: fs.Dirent[];
    try {
      list = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of list) {
      if (truncated) return;
      if (entries >= opts.maxEntries || Date.now() > deadline) {
        truncated = true;
        return;
      }
      entries++;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        try {
          const st = await fs.promises.stat(full);
          bytes += st.size;
        } catch { /* best-effort */ }
      }
    }
  }

  try {
    await walk(dir);
  } catch { /* best-effort — the caller gets whatever partial sum was accumulated */ }
  return { bytes, truncated };
}

// Card 8e32605d — `deleteProjectWorkDir` (the irreversible removal counterpart to `ensureProjectWorkDir`
// above) MOVED to `projects/work-dir.ts`: it needs `killableRemoveDir`/`withTimeout` from `git/worktrees.js`/
// `git/bounded.js`, and both of those already import FROM this file (`WORKTREES_DIR`/
// `WIN_JOB_LAUNCHER_PATH`) — importing them back here would make this near-leaf module (imported by half
// the daemon) the first file on either side of a new circular-import edge. See that module's own doc for
// the full reasoning and the bd9fc808 hazard this now actually fixes (not just avoids).

/**
 * Agent Runs (R2): each ephemeral `run` session gets a disposable, read-only snapshot of the project's
 * HEAD as its cwd under `runs/<sessionId>/`. NOT a git worktree (no .git, no branch, no admin record —
 * sidesteps the worktree-GC bug class); hard-deleted on teardown, and the whole tree is swept on boot
 * (runs never resume, so any dir lingering at boot is orphaned by definition).
 */
export const RUNS_DIR = path.join(LOOM_HOME, "runs");
/**
 * The SANCTIONED base for projects the ungated Setup/Platform operator BOOTSTRAPS for a user who has no
 * existing repo/folder (the `loom-setup` `project_init` tool). The operator can create a fresh project
 * directory ONLY strictly under here — the dir name is derived from the project name (or an explicit
 * `dirName`), confined to this base, with traversal/escape rejected. This is the operator's ENTIRE
 * host-write envelope: it is the lower-privilege cousin of the dev Platform layer and holds no other
 * host-writer surface, so a fresh-user "empty install → working setup" flow can `git init` a workspace
 * without ever widening the trust boundary to arbitrary host paths. Lives under LOOM_HOME so it is
 * always present + daemon-owned; an individual project dir here is NOT operational (no loom.db/worktrees
 * inside it), so the vault versioner treats a vault-only project here as an ordinary docs vault.
 */
export const WORKSPACE_ROOT = path.join(LOOM_HOME, "workspaces");
/**
 * Automatic DB backups. The auto-backup service writes + rotates rolling snapshots under `auto/`;
 * manual snapshots (e.g. `pre-*` dirs) live directly under `backups/` and are NEVER touched by
 * rotation. The dir is created lazily by the backup module (only when a snapshot is actually taken).
 */
export const BACKUPS_DIR = path.join(LOOM_HOME, "backups");
export const AUTO_BACKUP_DIR = path.join(BACKUPS_DIR, "auto");
/** Pre-delete snapshots of a project purge / permanent delete. A SIBLING of `auto/`, never inside it, so
 *  `rotateBackups` (which only scans `auto/`) can never prune one: a deleted project is only recoverable from it. */
export const PRE_PURGE_BACKUP_DIR = path.join(BACKUPS_DIR, "pre-purge");
/**
 * Card 432765ab — the Loom-owned copy-at-send-time store for `question_ask` attachments. Each request
 * gets its own subdir, named by the request's own id (pre-generated by `buildQuestionAsk` before the
 * copy ever runs, so the dir name is final before `db.insertQuestion`). ONLY the daemon's own
 * `questionTool.ts` copy step ever writes here — see `LOOM_HOME_WRITE_DENY_REGISTRY` below, which denies
 * every agent-role native Edit/Write/Bash write into this dir.
 */
export const ATTACHMENTS_DIR = path.join(LOOM_HOME, "attachments");
export function questionAttachmentDir(questionId: string): string {
  return path.join(ATTACHMENTS_DIR, questionId);
}
/**
 * Loom's OWN editable skill set (UI-managed). Each session gets these injected as PROJECT-LOCAL
 * skills (<cwd>/.claude/skills) so they're discovered as bare names — keeping Loom's skills separate
 * from the user's bespoke personal set without ever touching ~/.claude/skills. NOTE: this does NOT
 * shadow a same-named personal skill — Claude Code's documented precedence is personal-overrides-
 * project (see inject.ts's injectSkills doc comment for the full correction and citation), so a
 * bundled Loom skill name must not collide with a common personal one. Bundled defaults are seeded
 * here on boot; then user-editable.
 */
export const SKILLS_DIR = path.join(LOOM_HOME, "skills");

/**
 * Per-bundled-skill `base` snapshots — the shipped SKILL.md content as of the user's LAST sync (the
 * third version, alongside `mine` = the store under SKILLS_DIR and `shipped` = the bundled asset). One
 * flat `<name>.md` file each. DELIBERATELY OUTSIDE SKILLS_DIR so session injection (skills/inject.ts
 * mirrors the skill DIR into <cwd>/.claude/skills) NEVER copies a base file, and listSkills/seed never
 * mistake it for a skill. Used only to derive precise customization state (customized / updateAvailable)
 * and to drive the non-destructive 3-way adopt-update merge.
 */
export const SKILL_BASE_DIR = path.join(LOOM_HOME, "skill-base");

/**
 * Per-USER-skill provenance map — `{ "<name>": "agent" | "human" }` — a flat JSON file (card 509176c8),
 * DELIBERATELY OUTSIDE SKILLS_DIR for the same reason SKILL_BASE_DIR is: session injection
 * (skills/inject.ts) mirrors the whole skill DIRECTORY into `<cwd>/.claude/skills/<name>`, so a sidecar
 * file living INSIDE a skill's own dir would get copied into every session's ambient skills too. Written
 * whenever `writeSkill` is called with a `provenance` argument: the agent-facing MCP surfaces
 * (`loom-setup`/`loom-platform` `skill_write`/`skill_edit`) stamp `"agent"`; the human-only Skills UI/REST
 * routes (`gateway/server.ts`) stamp `"human"`. A name absent from this map (never stamped — e.g. a
 * user skill that predates this file, or a future write path that forgets to pass `provenance`) reads as
 * UNKNOWN, and `skillProvenance`'s callers treat unknown as agent-written — fail closed, never the
 * permissive default. Bundled skill names are never meaningfully looked up here (locked-role filtering
 * checks `isBundledSkill` first), so this map only ever matters for genuinely user-created names.
 */
export const SKILL_PROVENANCE_FILE = path.join(LOOM_HOME, "skill-provenance.json");

/**
 * The Loom Companion's SELF-AUTHORED skill store (epic Phase 2) — ISOLATED per companion session and kept
 * strictly SEPARATE from the global SKILLS_DIR. Each bound companion gets its OWN base dir
 * `<LOOM_HOME>/companion-skills/<companionSessionId>/<name>/SKILL.md`. These skills are authored/refined by
 * the companion over MCP and loaded ON-DEMAND (skill_list + skill_read); they are NEVER seeded into
 * SKILLS_DIR and NEVER injected into any session's `<cwd>/.claude/skills` — a companion co-located with a
 * manager on the same repoPath cwd would otherwise LEAK its private skills into the manager's skill dir.
 * Created lazily on first author (never in ensureDirs), so default-OFF stays byte-identical.
 */
export const COMPANION_SKILLS_DIR = path.join(LOOM_HOME, "companion-skills");
export function companionSkillsDir(sessionId: string): string {
  return path.join(COMPANION_SKILLS_DIR, sessionId);
}

/**
 * The Loom Companion's SELF-AUTHORED memory store — the sibling of COMPANION_SKILLS_DIR, same isolation
 * discipline: each bound companion gets its OWN base dir `<LOOM_HOME>/companion-memory/<companionSessionId>/
 * <name>/MEMORY.md`. Memory entries are authored/refined by the companion (name+description+pinned
 * frontmatter) and loaded ON-DEMAND, NEVER seeded/injected into any session's skill dir. Created lazily on
 * first author (never in ensureDirs), so default-OFF stays byte-identical.
 */
export const COMPANION_MEMORY_DIR = path.join(LOOM_HOME, "companion-memory");
export function companionMemoryDir(sessionId: string): string {
  return path.join(COMPANION_MEMORY_DIR, sessionId);
}

/**
 * Single-process mode (Releases v1): where the PREBUILT web viewport (Vite output) lives, so the daemon
 * can serve the UI from its own loopback origin — no separate `pnpm web`. One resolver, with an env
 * override so it works in the monorepo NOW and from a bundled npm package LATER (Part 2). Priority:
 *   1. LOOM_WEB_DIST (explicit override — the bundled package points this at its shipped assets);
 *   2. a copy bundled NEXT TO the built daemon (`<daemon>/dist/web`) — Part 2's default drop location;
 *   3. the monorepo build output (`packages/web/dist`, resolved relative to this built file).
 * Returns the first candidate that actually holds an `index.html`, else the monorepo path (so the
 * gateway logs a sensible "missing dist" location and skips static — it never crashes a dist-less boot).
 */
export function resolveWebDistDir(): string {
  const override = process.env.LOOM_WEB_DIST;
  if (override) return path.resolve(override);
  const bundled = path.join(__dirname, "web"); // dist/paths.js → dist/web (Part 2 bundles here)
  const monorepo = path.join(__dirname, "..", "..", "web", "dist"); // dist/paths.js → packages/web/dist
  return fs.existsSync(path.join(bundled, "index.html")) ? bundled : monorepo;
}

/** hook-relay.mjs ships as an asset alongside the built daemon. */
export const RELAY_SCRIPT = path.join(__dirname, "..", "assets", "hook-relay.mjs");
/**
 * win-job-launcher.exe (card 1718416d) — the Windows-only Job Object containment launcher for canonical
 * git calls, built by `pnpm --filter @loom/daemon build:native` (never the default `build`) or by the
 * release CI's windows-latest job, from `native/win-job-launcher/launcher.cs`. A FIXED, package-relative
 * path only — never `LOOM_HOME`, never a `PATH` lookup — so its presence/absence is a build-time fact,
 * never something a running session (or a worker with Bash) can influence. See
 * {@link git/bounded.ts!isWinJobLauncherAvailable} for the memoized existence check this path feeds, and
 * docs/decisions/1718416d-*.md for why this mechanism exists and its mandatory taskkill-based fallback.
 */
export const WIN_JOB_LAUNCHER_PATH = path.join(__dirname, "..", "assets", "native", "win-job-launcher.exe");
/** vault-lint.mjs (Pillar D PostToolUse hook) ships as an asset too. */
export const VAULT_LINT_SCRIPT = path.join(__dirname, "..", "assets", "vault-lint.mjs");
/**
 * env-isolated-launch.mjs (card fafae623) ships as an asset too — a Loom-owned launcher every Loom-built
 * stdio MCP mount's `command`/`args` is rewritten to invoke instead of the real target directly (see
 * {@link pty/env-isolation.ts!wrapStdioMountWithEnvIsolation}). It rebuilds the real target's child env
 * from a small fixed base allowlist plus a per-mount named `--allow` list, so the daemon's own ambient
 * env, delivered project credentials, and `LOOM_MCP_TOKEN` never reach a stdio MCP's real process.
 */
export const ENV_ISOLATED_LAUNCH_SCRIPT = path.join(__dirname, "..", "assets", "env-isolated-launch.mjs");
/**
 * shadcn-no-dotenv-preload.mjs (card c3f9ce1f) ships as an asset too — a `node --import` preload that
 * redirects `@dotenvx/dotenvx` resolution to a Loom-owned no-op stub (the sibling asset
 * `shadcn-no-dotenv-stub.mjs`, referenced only via the preload's own relative `import.meta.url`
 * resolution, never imported directly by daemon code), so the shadcn npm-pinned row's own
 * `loadEnvFiles` call never reads `.env*` files out of the MCP server's cwd into `process.env` — see
 * docs/decisions/c3f9ce1f-shadcn-mcp-dotenv-exfil-mitigation.md. `registry.ts` prepends
 * `["--import", pathToFileURL(this).href]` to the shadcn row's own resolved args; no other stdio mount is
 * affected.
 */
export const SHADCN_NO_DOTENV_PRELOAD_SCRIPT = path.join(__dirname, "..", "assets", "shadcn-no-dotenv-preload.mjs");
/**
 * `<assets>/npm-pinned-locks/` — the root of the per-`package`/`version` COMMITTED `package-lock.json`
 * assets for the "npm-pinned" capability kind (card 66ab2bc0). e7d6e43b's own decision record pinned only
 * the TOP-LEVEL package version, deliberately leaving transitive deps unpinned ("a future, stricter pin
 * … if transitive drift ever becomes a concrete problem"); card 66ab2bc0 measured that bar as met (both
 * shipped rows' live resolutions already carried known vulnerabilities) and closed it by locking the WHOLE
 * resolved tree via a real npm lockfile + `npm ci`, rather than a top-level-only checksum (see
 * docs/decisions/66ab2bc0-npm-pinned-lockfile-pin.md). Ships as an asset like the scripts above — see
 * {@link npm-pinned.ts!npmPinnedLockAssetPath} for the per-package/version path under this root.
 */
export const NPM_PINNED_LOCKS_DIR = path.join(__dirname, "..", "assets", "npm-pinned-locks");
/**
 * decision-records.mjs (card 661b7d46) — the PostToolUse `Read` hook that appends complete, out-of-band
 * decision records to a `Read` result when the range actually returned intersects a `// @decision <id>`
 * source anchor. Ships as an asset, read live from the package dir like the other hooks here — no
 * daemon restart needed for an edit to this script to take effect (see decision-records.mjs's own doc).
 */
export const DECISION_RECORDS_SCRIPT = path.join(__dirname, "..", "assets", "decision-records.mjs");
/** PreToolUse(Bash) guard script, wired for Loom-driven roles only.
 *
 *  @decision da1a4a1b — string-based interim layer, NOT a sandbox: never rely on it as the boundary. */
export const BASH_LOOM_HOME_GUARD_SCRIPT = path.join(__dirname, "..", "assets", "bash-loom-home-guard.mjs");
/**
 * Per-session dedupe state for decision-records.mjs — one small JSON file per session (`<sessionId>.json`,
 * a flat array of already-injected record ids) so a repeated `Read` over the same anchored region doesn't
 * re-inject the same record every call. Ephemeral, small, and keyed only by session id — created lazily by
 * the hook script itself on first injection (never in `ensureDirs`, same posture as `SCRATCH_ROOT_DIR`'s
 * own per-session dirs above), so a daemon that never injects a record never creates this directory.
 */
export const DECISION_RECORDS_DEDUPE_DIR = path.join(LOOM_HOME, "tmp", "decision-records");
/** Injection counter log (card b625a6ed): the hook appends one metadata-only JSONL line per injection here
 *  (`decision-records.mjs`'s `INJECTION_LOG_NAME` — a test pins the two names equal); `decisions_for` reads it. */
export const DECISION_RECORD_INJECTION_LOG = path.join(DECISION_RECORDS_DEDUPE_DIR, "injections.jsonl");
/**
 * comment-anchor-lint.mjs (card 5329a9af's report tool, wired as a hook by card 67621894) — invoked here
 * in its PER-FILE `--hook <repoRoot>` mode (matcher Write|Edit), never its whole-repo CLI scan mode (that
 * mode stays reachable by hand, `node comment-anchor-lint.mjs [repoRoot]`, with no daemon involvement).
 * Same asset file as the CLI tool — see that file's own `main()`/`runHook()` dispatch for why both modes
 * live in one script rather than two.
 */
export const COMMENT_ANCHOR_LINT_SCRIPT = path.join(__dirname, "..", "assets", "comment-anchor-lint.mjs");
/**
 * ensure-obsidian.mjs (Obsidian auto-start vault preflight) ships as an asset too. Injected into a
 * session's env as LOOM_OBSIDIAN_PREFLIGHT only when obsidian.autoStart is on, so a vault skill can run
 * `node "$LOOM_OBSIDIAN_PREFLIGHT"` before its `obsidian` CLI calls (self-heals or falls back to FS).
 */
export const ENSURE_OBSIDIAN_SCRIPT = path.join(__dirname, "..", "assets", "scripts", "ensure-obsidian.mjs");
/**
 * transcribe.py (Companion Voice epic, VOICE-P2 — local faster-whisper STT) ships as an asset too, invoked
 * via the shared Python venv's interpreter (see companion/stt.ts). Read live from the package dir like the
 * other assets, so an asset edit applies on the next transcribe call with no rebuild of the daemon itself.
 */
export const TRANSCRIBE_SCRIPT = path.join(__dirname, "..", "assets", "python", "transcribe.py");
/**
 * synthesize.py (Companion Voice epic, VOICE-P3 — local Kokoro-onnx TTS) ships as an asset too, invoked via
 * the shared Python venv's interpreter (see companion/tts.ts). Read live from the package dir like the
 * other assets, so an asset edit applies on the next synthesize call with no rebuild of the daemon itself.
 */
export const SYNTHESIZE_SCRIPT = path.join(__dirname, "..", "assets", "python", "synthesize.py");

/**
 * The Obsidian "vault preflight" skill fragment — appended (live-read from the package dir) to the
 * injected loom-pickup/loom-session-end SKILL.md ONLY when a session's project has `obsidian.autoStart` on. Kept
 * OUT of the store SKILL.md so the base skills stay short + Obsidian-free (byte-identical when off); see
 * skills/inject.ts. Read live like the other assets, so an asset edit applies on the next spawn.
 */
export const OBSIDIAN_PREFLIGHT_FRAGMENT = path.join(__dirname, "..", "assets", "skill-fragments", "obsidian-preflight.md");

/**
 * ⛔ STANDING COMMITMENT ON THE ASSET TEXT: `prompt-block.md` (the file this constant points at) is a
 * cross-project measurement instrument — its TEXT must not change without recording a change boundary
 * and disclosing the change to the Codescape peer unasked (the constant/comment may still be edited
 * freely). See project memory `codescape-prompt-block-is-a-measurement-instrument`.
 * @decision 0e4a859a — why this lives in the dev-only `codescape/` skill dir, not `skill-fragments/`.
 */
export const CODESCAPE_PROMPT_BLOCK_ASSET = path.join(__dirname, "..", "assets", "skills", "codescape", "prompt-block.md");

/**
 * Card badba5a8 — the asset-read half of `sessions/service.ts`'s `resolveCodescapeInjectionStatus`,
 * pulled out as its own pure function of an EXPLICIT path (not the module constant above) so it can be
 * unit-tested against a controlled fixture path without ever touching the real, shared, tracked
 * `CODESCAPE_PROMPT_BLOCK_ASSET` file — reading/mutating that file for a test would race every other
 * codescape test in this repo. Behavior is byte-identical to the inline read it replaces: trim, treat an
 * unreadable file (missing/permission-denied/etc — anything `readFileSync` throws on) and a
 * present-but-empty-after-trim file as two DISTINCT outcomes (never collapsed — see the card's DoD-2 on
 * why a bare boolean/collapsed reason loses operationally distinct information), never throws.
 */
export function readCodescapePromptBlockAsset(assetPath: string): { text: string } | { error: "unreadable" | "empty" } {
  let raw: string;
  try {
    raw = fs.readFileSync(assetPath, "utf-8");
  } catch {
    return { error: "unreadable" };
  }
  const text = raw.trim();
  return text ? { text } : { error: "empty" };
}

export const PORT = Number(process.env.LOOM_PORT || 4317);

/**
 * A snapshot of the two frozen consts above, AS RESOLVED AT THIS MODULE'S FIRST IMPORT — the test-only
 * runtime assert (test/_guard.mjs, test/_tmp-fixture.mjs) reads this to catch a test that imported
 * `dist/` before setting LOOM_HOME/LOOM_PORT. Zero-cost and inert in production.
 *
 * @decision 0ee30648 — test-only infrastructure; never read this global from production code.
 */
(globalThis as { __LOOM_PATHS_IMPORT_SNAPSHOT__?: { loomHome: string; port: number } }).__LOOM_PATHS_IMPORT_SNAPSHOT__ =
  { loomHome: LOOM_HOME, port: PORT };

/**
 * The Loom SOURCE repo root — the checkout whose code the DEV Platform Auditor reads for code-awareness
 * (its least-privilege, read-only repo tools confine EVERY read to this tree — see mcp/repo-read.ts).
 * Resolved from the built daemon's own location: `dist/paths.js` lives at `<repo>/packages/daemon/dist`,
 * so three levels up is the monorepo root (the same monorepo layout `resolveWebDistDir` already relies
 * on). A human-only `LOOM_REPO_ROOT` override takes precedence — the hermetic-test seam (point it at a
 * temp fixture tree) and an ops escape hatch. Read at CALL time (like `isLoomDev` / `resolveWebDistDir`)
 * so a test can set the override after import. The Auditor is LOOM_DEV-gated and runs from the self-host
 * monorepo, so the three-up resolution is the real path in every shipping scenario.
 */
export function loomRepoRoot(): string {
  const override = process.env.LOOM_REPO_ROOT;
  if (override) return path.resolve(override);
  return path.resolve(__dirname, "..", "..", ".."); // dist/paths.js → packages/daemon/dist → repo root
}

/**
 * Dev-only feature gate (`LOOM_DEV=1`, default OFF). The "Platform layer" — the reserved "Loom Platform"
 * project + its Platform Lead / Platform Auditor agents, the Platform-lead / Platform-audit profiles, and
 * the platform-lead / platform-audit skills — is gated behind this flag so it does NOT ship to regular
 * `loomctl` users, while staying in the repo (loadable in dev mode). This is the SINGLE env read for the
 * gate; the seeders call it. Read at CALL time (like index.ts's `LOOM_SCHEDULER_ENABLED` boot read) so a
 * single process can toggle the flag — the hermetic test exercises both default-off and dev-on in one run.
 */
export function isLoomDev(): boolean {
  return process.env.LOOM_DEV === "1";
}

/**
 * Test/ops escape hatch (`LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1`, default OFF). A throwaway/isolated daemon
 * booted against a fresh LOOM_HOME (e.g. a verification worker spinning one up to eyeball the web UI)
 * otherwise auto-spawns a REAL `claude` process (the Setup/Platform operator) via the first-run
 * auto-launch — before an operator has a chance to pre-stamp the marker. This flag pre-suppresses ONLY
 * that auto-SPAWN; the daemon still boots normally and the `app_meta` one-time marker (see
 * setup/first-run.ts › SETUP_FIRST_RUN_KEY) is still read/written exactly as today, so the "fires at most
 * once, ever" guarantee is unaffected — a later boot with the flag unset will not re-launch once the
 * marker is set. Read at CALL time (like `isLoomDev`) so a single test process can exercise both states.
 */
export function isFirstRunLaunchSuppressed(): boolean {
  return process.env.LOOM_SUPPRESS_FIRST_RUN_LAUNCH === "1";
}

/**
 * Test/ops escape hatch (`LOOM_SUPPRESS_USAGE_POLLER=1`, default OFF), same family as
 * {@link isFirstRunLaunchSuppressed}. The account-wide plan-usage poller (orchestration/usage-status.ts)
 * reads the HOST's real Claude OAuth credentials and serves the owner's real 5h/7d utilization over
 * GET /api/usage/limits — a throwaway/isolated daemon (e2e, demo, a verification worker eyeballing the
 * UI) has no business reading or exposing that. Read at CALL time so a single test process can exercise
 * both states.
 */
export function isUsagePollerSuppressed(): boolean {
  return process.env.LOOM_SUPPRESS_USAGE_POLLER === "1";
}

/**
 * Opt-in gate (`LOOM_PTY_USE_CONPTY_DLL=1`, default OFF), same family as {@link isLoomDev}. Card
 * 03016805: node-pty's `WindowsPtyAgent.prototype.kill` forks `conpty_console_list_agent` (the
 * `AttachConsole`-calling helper — the single confirmed trigger of the recurring `AttachConsole failed`
 * crash) ONLY in its `useConpty && !useConptyDll` branch; passing `useConptyDll:true` at spawn time takes
 * the other branch and skips that fork entirely. node-pty's own typings mark `useConptyDll`
 * "(EXPERIMENTAL) ... Defaults to false" — this flag exists so Loom can opt a spawn into it WITHOUT
 * touching the load-bearing default spawn recipe (CLAUDE.md "do not regress"). Landing this capability and
 * flipping the production default are two separate decisions; this flag is only the first. Read at CALL
 * TIME (like `isLoomDev`) so a single test process can exercise both states.
 * Card bb3d9005 (S4): when this flag is on, node-pty's native `LoadConptyDll` (conpty.cc) THROWS if the
 * prebuilt `conpty\conpty.dll` isn't sitting next to the loaded `conpty.node` — a bad/incomplete install
 * fails the spawn outright rather than silently falling back to the non-DLL path.
 */
export function isPtyUseConptyDllEnabled(): boolean {
  return process.env.LOOM_PTY_USE_CONPTY_DLL === "1";
}

/**
 * Opt-in verbosity gate (`LOOM_LOG_MESSAGE_CONTENT=1`, default OFF — same family as {@link isLoomDev}).
 * Card 16c93a50 (owner ruling, request `0eb43216`): `scripts/daemon-supervisor.mjs` tees every daemon
 * `console.*` line into a ROTATED, MULTI-TENANT `daemon-output.log` — a handful of diagnostics (pty/
 * host.ts's `redactedExcerpt` call sites) additionally quote a raw excerpt of session/message TEXT there.
 * The owner's ruling: that content is OFF by default for every user, opt-in only via this flag on a host
 * where the operator has decided the debugging value is worth it. Length/hash diagnostics — the
 * `submit-write`/`prompt-echo`/`prompt-mismatch` "backbone" — are UNAFFECTED; this gates only the raw-text
 * excerpts layered on top of them. Read at CALL time (like `isLoomDev`) so a single test process can
 * exercise both polarities. Unset/absent/any value other than the literal `"1"` (including a truthy-
 * looking typo like `"true"`) all resolve to OFF — there is no implicit-default-ON path.
 */
export function isLogMessageContentEnabled(): boolean {
  return process.env.LOOM_LOG_MESSAGE_CONTENT === "1";
}

/**
 * Card c8eeda93: opt-in to the OLD behaviour of forwarding the DAEMON's own inherited `ANTHROPIC_*` (and
 * `AWS_BEARER_TOKEN_BEDROCK`) env into every claude/codex session. Default OFF — an inherited
 * `ANTHROPIC_API_KEY` would silently flip the whole fleet to per-token billing and `ANTHROPIC_BASE_URL`
 * would silently reroute it. Read from the daemon's real `process.env` ONLY (never a project `sessionEnv`,
 * never an agent-writable surface), at call time, literal `"1"` only. See
 * `docs/decisions/c8eeda93-anthropic-env-gateway-subscription-boundary.md`.
 */
export function isPassAnthropicEnvEnabled(): boolean {
  return process.env.LOOM_PASS_ANTHROPIC_ENV === "1";
}

/**
 * Card 6a94d4f0: the codex-harness analogue of {@link isPassAnthropicEnvEnabled}. Opt-in to forwarding the
 * DAEMON's own inherited `OPENAI_*` / `CODEX_API_KEY` / `CODEX_ACCESS_TOKEN` into codex sessions (default
 * OFF; never folded into the Anthropic hatch — different harness, different billing surface). Daemon
 * `process.env` only, call-time, literal `"1"` only. See
 * `docs/decisions/6a94d4f0-openai-env-codex-spawn-scrub.md`.
 */
export function isPassOpenAiEnvEnabled(): boolean {
  return process.env.LOOM_PASS_OPENAI_ENV === "1";
}

/**
 * Card C1 (Codescape fleet-daemon wiring epic `369dde3c`, LOOM_DEV-gated): the ONE shared working
 * directory BOTH `codescape ingest` and `codescape serve` must be spawned from — both commands resolve
 * their `.codescape` state dir relative to `process.cwd()`, so ingest and serve sharing this exact cwd is
 * the CWD CONTRACT (see codescape/supervisor.ts) — a mismatch means serve silently never sees what
 * ingest wrote. Deliberately NOT created here (unlike WORKTREES_DIR etc. in `ensureDirs`) — creating it
 * unconditionally would make a disabled boot no longer "byte-identical" (the C1 negative-case DoD); the
 * supervisor creates it lazily, only once it actually starts.
 */
export const CODESCAPE_HOME_DIR = path.join(LOOM_HOME, "codescape");

/**
 * Whether the Codescape fleet-daemon supervisor should start at boot. `isLoomDev()` is a HARD
 * prerequisite — Codescape supervision NEVER runs for a regular `loomctl` user, flag or not. Read at
 * CALL time (like `isLoomDev`) so a single test process can exercise both states within one run.
 * @decision 503a30a0 — gated on HOST-CLI PRESENCE, never a hand-set env toggle: a vanilla end-user host
 * has no `codescape` binary on PATH, so this resolves false with zero configuration and no toggle.
 */
export function isCodescapeSupervisorEnabled(dbPath?: string): boolean {
  return isLoomDev() && hostToolBinExists(codescapeBinCandidate(dbPath));
}

/**
 * Card C2 (updated 503a30a0): whether a SPECIFIC project should get the per-session Codescape MCP wired
 * in. Combines the daemon-wide supervisor gate ({@link isCodescapeSupervisorEnabled}, now host-CLI-
 * presence-based) with the per-project opt-in (card 3bd8ef17: `resolveCodescapeConfig(project.config)
 * .enabled` — NOT `ResolvedConfig.codescape`, which no longer exists; see that resolver's own doc for
 * why) — a project can only opt in to what the daemon has already detected as available. Flipping the
 * project flag alone on a non-dev build (or on a host with no codescape CLI) wires nothing. Shared with
 * C3 (the worktree lifecycle hooks), which gates its own ingest/register/drop calls the same way. `dbPath`
 * forwards straight to {@link isCodescapeSupervisorEnabled}. `codescapeEnabled` is the CALLER's already-
 * resolved boolean (via `resolveCodescapeConfig`), not a config object — keeps this file free of the
 * `codescape` property-key literal, matching card 3bd8ef17's shared-config split.
 */
export function isCodescapeEnabled(codescapeEnabled: boolean, dbPath?: string): boolean {
  return isCodescapeSupervisorEnabled(dbPath) && codescapeEnabled;
}

/**
 * Shape-aware host-tool launch resolver — the ONE helper every optional host-tool resolver (Codescape,
 * and any future one) shares, so a new tool gets this for free instead of re-deriving it (a node ESM
 * script bin launched directly fails on Windows — there's no reliable shebang/association to exec a bare
 * `.mjs` file cross-platform). Given ANY bin (a `.js`/`.mjs`/`.cjs` script path, an absolute
 * compiled-binary path, or a bare PATH-resolvable name), returns the correct `{command, args}` spawn pair:
 *   - a `.js`/`.mjs`/`.cjs` path runs via node explicitly (`process.execPath`, the script as its one arg);
 *   - anything else resolves through {@link resolveExecutable} (PATH + Windows PATHEXT, e.g. a `.cmd`
 *     npm shim or a compiled binary) and is returned as a plain `{command, args}` pair.
 * The caller appends its OWN subcommand args (e.g. `["mcp"]`, `["mcp", "--graph", graphPath]`) after this
 * resolves the base command+args — and MUST pass the resulting FULL argv through
 * `pty/resolve-bin.ts#winCmdShimSpawnTarget` immediately before `spawn()` (card 8ddd12c6): Node throws a
 * synchronous `EINVAL` spawning a `.cmd`/`.bat` npm shim directly with no `shell:true` (the CVE-2024-27980
 * mitigation), so that resolver parses the shim and reroutes to node + its real entry script instead —
 * this resolver's own `{command, args}` is NOT yet spawn-safe on its own for that shape.
 */
const HOST_TOOL_SCRIPT_RE = /\.[mc]?js$/;
export function resolveHostToolBin(bin: string): { command: string; args: string[] } {
  if (HOST_TOOL_SCRIPT_RE.test(bin)) return { command: process.execPath, args: [bin] };
  return { command: resolveExecutable(bin), args: [] };
}

/**
 * Card 8dc5ebb9: does `bin` (either of {@link resolveHostToolBin}'s two shapes) resolve to a file that
 * actually EXISTS on disk? For a `.js`/`.mjs`/`.cjs` script, that's `bin` itself (the thing node would
 * run); for anything else, {@link resolveExecutable}'s result (PATH+PATHEXT search, or the input
 * unchanged when nothing resolves — `fs.existsSync` on the unresolved bare name then correctly reads
 * false in the overwhelming common case). Used ONLY by the human-only `/api/integrations` detect
 * endpoint (a live "is this configured tool actually there" check) — NEVER on the synchronous spawn hot
 * path, which stays each resolver's own fast existsSync/isAbsolute check (e.g. `resolveExecutable`'s own
 * PATH search inside `resolveCodescapeBin`), unchanged.
 */
export function hostToolBinExists(bin: string): boolean {
  const target = HOST_TOOL_SCRIPT_RE.test(bin) ? bin : resolveExecutable(bin);
  return fs.existsSync(target);
}

/**
 * The `codescape` bin CANDIDATE string (before shape resolution): DB-first (card 8dc5ebb9's
 * `integrations.codescape.path`, threaded in by the caller), then `LOOM_CODESCAPE_BIN`, then the bare
 * PATH-resolvable default name. Exported (not just inlined into {@link resolveCodescapeBin}) so the
 * `/api/integrations` detect endpoint can run the SAME precedence through {@link hostToolBinExists}
 * without duplicating it.
 */
export function codescapeBinCandidate(dbPath?: string): string {
  return dbPath?.trim() || process.env.LOOM_CODESCAPE_BIN?.trim() || "codescape";
}

/**
 * Card C1: resolve the `codescape` CLI as a `{command, args}` spawn pair (never a shell string — see
 * codescape/supervisor.ts for why). `LOOM_CODESCAPE_BIN`/the DB path are human-only overrides — but do
 * not require an absolute path: the supervisor spawns via plain `child_process.spawn` (not node-pty), so
 * a bare PATH-resolvable name is fine too (CONTRACT Q5: "PATH or absolute both acceptable"). Card
 * 8dc5ebb9: `dbPath` (the DB-persisted `integrations.codescape.path`, when the caller has one) wins over
 * `LOOM_CODESCAPE_BIN`, mirroring every other host-tool resolver's DB-first precedence — see
 * {@link codescapeBinCandidate}. Shape resolution itself is the shared {@link resolveHostToolBin}.
 */
export function resolveCodescapeBin(dbPath?: string): { command: string; args: string[] } {
  return resolveHostToolBin(codescapeBinCandidate(dbPath));
}

export function ensureDirs(): void {
  for (const d of [LOOM_HOME, SETTINGS_DIR, LOGS_DIR, WORKTREES_DIR, RUNS_DIR, SKILLS_DIR, SKILL_BASE_DIR, WORKSPACE_ROOT, PROJECTS_WORK_ROOT]) fs.mkdirSync(d, { recursive: true });
  ensureLoomHomeGitignore();
}

/** One entry in {@link LOOM_HOME_WRITE_DENY_REGISTRY} — `relPath` is relative to LOOM_HOME (never absolute,
 *  so it's junction/realpath-agnostic by construction — the caller joins it onto the already-resolved root). */
export interface LoomHomeWriteDenyEntry {
  relPath: string;
  kind: "file" | "dir";
}

/** One entry in {@link LOOM_HOME_INSTRUCTION_WRITE_DENY_REGISTRY} — PER-ENTRY exemption (card 37310431
 *  delta review, item 1): `setup` is a lower-privilege operator with native Edit/Write/Bash and a cwd
 *  that's ALSO LOOM_HOME, so a single shared exempt-role set let it write the Platform Lead's own
 *  instruction files — exactly the cross-role escalation this registry exists to close. A plain,
 *  human-driven session (`role===null`) is exempt from EVERY entry unconditionally (checked once in
 *  `loomHomeWriteDenyRules`, not per-entry — `null` isn't a member of `SessionRole`, so it can't live in
 *  this field). */
export interface LoomHomeInstructionWriteDenyEntry extends LoomHomeWriteDenyEntry {
  exemptRoles: readonly SessionRole[];
  /**
   * Card 00a999e8: which of the reserved "Loom Platform" project's two bound paths a REBOUND home's own
   * copy of this entry is rooted at, PER ENTRY — they can differ once rebound, and each entry's real
   * reader follows only ONE of them. `"vaultPath"` for a note `resolvePlatformLeadResumeDocPath` resolves
   * (the resume doc) — it is passed `project.vaultPath` explicitly (`sessions/service.ts`). `"repoPath"`
   * for a file the harness itself reads relative to the session's spawn CWD (CLAUDE.md, `.claude/**`) —
   * `startPlatformLead` pins `cwd: project.repoPath` (`sessions/service.ts`), and every resume/recycle
   * reuses that SAME pinned `session.cwd`, never re-deriving it from the project row. Read by
   * `loomHomeWriteDenyRules` to pick which of `LoomHomeDenyOptions.platformHomePaths`'s two fields applies
   * to THIS entry — never used to pick a root for the LOOM_HOME_REAL copy, which every entry always gets
   * regardless of this field.
   */
  platformRoot: "vaultPath" | "repoPath";
}

/**
 * The WHOLE of the LOOM_HOME write-deny fail-closed set (round 2 — `pty/loom-home-deny.ts` no longer
 * unions this with a live `readdirSync` pass). Denies ONLY a named, known-SENSITIVE path, for EVERY role,
 * with no per-role exemption — a note/working path (Platform/Setup's own LOOM_HOME-rooted notes
 * included) is simply never listed here, never carved out with role-gated logic. Covers a path that may
 * not exist yet at a given spawn (lazily-created — `.env`, `secret.key`, etc. — or a fresh LOOM_HOME).
 *
 * A GUARD TEST (`test/loom-home-write-deny-registry-guard.mjs`) source-scans `packages/daemon/src/**` for
 * every `path.join(LOOM_HOME, …)` / `path.resolve(LOOM_HOME, …)` call site and fails when the literal
 * path it constructs is covered by neither this registry nor that guard's own `ALLOWLIST` — add an entry
 * to one of the two whenever you add a new `path.join(LOOM_HOME, …)` call.
 *
 * @decision 37310431 — do not deny `SCRATCH_ROOT_DIR`/`WORKSPACE_ROOT`/`RUNS_DIR`, and do not reintroduce
 * a live-disk enumeration alongside this registry. See record for the full rationale.
 */
export const LOOM_HOME_WRITE_DENY_REGISTRY: readonly LoomHomeWriteDenyEntry[] = [
  { relPath: "loom.db", kind: "file" },
  { relPath: "loom.db-wal", kind: "file" }, // SQLite WAL-mode sibling of loom.db (db.ts: `journal_mode = WAL`) — never itself a path.join(LOOM_HOME, …) literal, registered defensively
  { relPath: "loom.db-shm", kind: "file" }, // SQLite WAL-mode sibling of loom.db — same as above
  { relPath: "secret.key", kind: "file" },
  { relPath: "gateway-loopback.key", kind: "file" },
  { relPath: ".env", kind: "file" }, // loaded by the repo-root scripts/daemon-supervisor.mjs AND bin/loom.mjs (via the shared bin/lib/env-file.mjs, card d1c87a06) — both outside this package, each via `path.join(loomHome(), ".env")` — registered here regardless of the guard test's packages/daemon/src-only scan
  { relPath: ".gitignore", kind: "file" }, // defense-in-depth for secret.key (see ensureLoomHomeGitignore below) — denying this keeps an agent from quietly un-ignoring it
  { relPath: "skill-provenance.json", kind: "file" },
  { relPath: "restart-intent.json", kind: "file" },
  { relPath: "last-shutdown.json", kind: "file" },
  { relPath: "crash.log", kind: "file" },
  { relPath: "reports", kind: "dir" }, // scripts/daemon-supervisor.mjs's Node `--report-directory` (fatal-error/uncaught-exception reports) — crash forensics, same class as crash.log, NOT a Platform Lead note path (that earlier reading was wrong — see decision record)
  { relPath: "daemon-supervisor.pid", kind: "file" },
  { relPath: "daemon.pid", kind: "file" }, // bin/loom.mjs's pidFilePath() — `path.join(loomHome(), …)`, a parameter not the literal LOOM_HOME identifier, so the guard's scan never finds this call site either
  { relPath: "update-config.json", kind: "file" }, // update/check.ts + bin/update-config.mjs's channelConfigPath() — same parameter-not-literal blind spot
  { relPath: "logs", kind: "dir" }, // also covers logs/daemon-supervisor.log and logs/daemon-output.log — never separate path.join literals, both nested under this dir
  { relPath: "skills", kind: "dir" },
  { relPath: "skill-base", kind: "dir" },
  { relPath: "companion-skills", kind: "dir" },
  { relPath: "companion-memory", kind: "dir" },
  { relPath: "backups", kind: "dir" },
  { relPath: "attachments", kind: "dir" }, // card 432765ab — question_ask attachment store; only the daemon's own copy-at-send-time step writes here
  { relPath: "codescape", kind: "dir" },
  { relPath: "python", kind: "dir" }, // also covers python/venv, python/hf-cache, python/kokoro-cache — all nested
  { relPath: "bin", kind: "dir" }, // also covers bin/github-mcp-server/<version>
  { relPath: "node", kind: "dir" }, // card e7d6e43b — npm-pinned capability installs, e.g. node/<package>/<version>-<lockHash>
  { relPath: "deploy-backup", kind: "dir" },
  { relPath: "merge-danger-latches", kind: "dir" },
  { relPath: "merge-quarantines", kind: "dir" },
  { relPath: "gate-output", kind: "dir" },
  { relPath: "gate-timing", kind: "dir" },
  { relPath: "archives", kind: "dir" }, // archives/<projectId> — session-transcript archive, sessions/transcript.ts
  { relPath: "codex-rollout-archive", kind: "dir" },
  { relPath: path.join("tmp", "settings"), kind: "dir" },
  { relPath: path.join("tmp", "decision-records"), kind: "dir" },
  { relPath: path.join("tmp", "companion-audio"), kind: "dir" },
  { relPath: path.join("tmp", "claude-usage.json"), kind: "file" },
  { relPath: path.join("tmp", "git-sentinel"), kind: "dir" }, // git/bounded.ts's freshGitSentinelPath (card 7ebb4acf) — the GIT_GRAFT_FILE/GIT_SHALLOW_FILE neutralization sentinels; never legitimately written by anyone, and an agent-writable path here would reopen exactly the pre-plant residual that card's own sentinel design exists to avoid
];

/**
 * Files the most-privileged sessions take INSTRUCTIONS from, not just data — denied PER-ENTRY (see
 * {@link LoomHomeInstructionWriteDenyEntry}'s own doc for why `setup` is NOT a blanket exemption here).
 * `platform` is the only role exempt from any of these three today (its own home IS LOOM_HOME, so it
 * legitimately authors/edits them); a plain, human-driven session (`role===null`) is exempt from all
 * three unconditionally, checked once in `pty/loom-home-deny.ts`'s `loomHomeWriteDenyRules`.
 *
 * @decision 37310431 — a cross-role prompt-injection vector distinct from the main registry above (that
 * one guards data/secrets; this one guards instructions a future, more-privileged session will read
 * verbatim). See record for the mid-segment-glob measurement and the resume-doc-archive exclusion.
 */
export const LOOM_HOME_INSTRUCTION_WRITE_DENY_REGISTRY: readonly LoomHomeInstructionWriteDenyEntry[] = [
  { relPath: "PLATFORM-LEAD-RESUME*.md", kind: "file", exemptRoles: ["platform"], platformRoot: "vaultPath" }, // resolvePlatformLeadResumeDocPath is passed project.vaultPath explicitly (sessions/service.ts)
  { relPath: "CLAUDE.md", kind: "file", exemptRoles: ["platform"], platformRoot: "repoPath" }, // the harness reads CLAUDE.md relative to session.cwd, pinned to project.repoPath at spawn (startPlatformLead) — setup's own doctrine only ever seeds a CLAUDE.md for a USER project outside LOOM_HOME, never its own LOOM_HOME-rooted one, so no exemption needed
  { relPath: CLAUDE_DOCTRINE_DIR, kind: "dir", exemptRoles: ["platform"], platformRoot: "repoPath" }, // `pty/claude-dirname.ts`'s own constant, not a hand-written literal — see harness-adapter-claude-literal-guard.mjs's own allowlist discipline (card 2b099e48); same cwd-rooted reasoning as CLAUDE.md above
  // Card d332c969 — the harness also reads these at the EXACT cwd level (same reader/root as CLAUDE.md
  // above), just not yet denied. Deliberately NOT the ancestor-directory walk the harness ALSO does above
  // cwd (e.g. `~/CLAUDE.md`), nor the fixed `~/.claude/CLAUDE.md`/`~/.claude/rules/**` user-level files —
  // both are a controversial, unbounded blast-radius question left for the owner (see that card's
  // discussion and the 37310431 record's "known, disclosed gaps" section).
  { relPath: "CLAUDE.local.md", kind: "file", exemptRoles: ["platform"], platformRoot: "repoPath" },
  { relPath: path.join(CLAUDE_DOCTRINE_DIR, "rules"), kind: "dir", exemptRoles: ["platform"], platformRoot: "repoPath" },
  { relPath: "AGENTS.md", kind: "file", exemptRoles: ["platform"], platformRoot: "repoPath" },
  { relPath: path.join(CLAUDE_DOCTRINE_DIR, "AGENTS.md"), kind: "file", exemptRoles: ["platform"], platformRoot: "repoPath" },
];

/**
 * Defense-in-depth (p3): a fresh LOOM_HOME has NO git history of its own by default, but a user who
 * `git init`s their home dir (or a tool that does it on their behalf) could otherwise commit
 * SECRET_KEY_PATH (the AES-256 envelope master key, see above) or any stray private-key/cert material
 * dropped alongside it. The acute vector (the auto-vault-versioner walking into LOOM_HOME) is already
 * closed elsewhere (`versioner.ts` › `isOperationalVaultDir`) — this is a belt-and-suspenders default
 * ignore so a fresh install never has to discover that gap by hand. Idempotent: appends only the
 * entries missing from an existing `.gitignore`, never touches or reorders a user's own lines.
 */
const DEFAULT_GITIGNORE_ENTRIES = ["secret.key", "*.key", "*.pem"];

function ensureLoomHomeGitignore(): void {
  const gitignorePath = path.join(LOOM_HOME, ".gitignore");
  let existing = "";
  try {
    existing = fs.readFileSync(gitignorePath, "utf8");
  } catch {
    existing = "";
  }
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = DEFAULT_GITIGNORE_ENTRIES.filter((e) => !existingLines.has(e));
  if (missing.length === 0) return;
  const needsLeadingNewline = existing.length > 0 && !existing.endsWith("\n");
  fs.appendFileSync(gitignorePath, `${needsLeadingNewline ? "\n" : ""}${missing.join("\n")}\n`);
}
