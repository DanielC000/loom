import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "./db.js";
import { resolveWebDistDir, WORKTREES_DIR } from "./paths.js";
import { getCachedProjectsWorkRootUsage, kickProjectsWorkRootUsageRefresh } from "./sessions/project-work-dir-usage.js";
import { loomVersion } from "./version.js";
import { computeDeployStaleness, computeDeployStalenessAsync, readBuildInfo, type DeployStalenessResult } from "./deploy-staleness.js";
import { deployStalenessDeadlineExceeded } from "./deploy-staleness.js";
import { skillStoreStaleness, type SkillStoreStaleness } from "./skills/store.js";
import {
  skillAssetsGitStatus,
  deriveSkillAssetsSyncState,
  type SkillAssetsGitStatus,
  type SkillAssetsSyncState,
} from "./skills/assets-git-status.js";
import {
  SCRATCH_ROOT_WARN_BYTES,
  getBootScratchGcSweepOutcome,
  type ScratchGcSweepOutcome,
} from "./sessions/scratch-gc.js";
import {
  getCachedScratchLargestDirs,
  getCachedScratchRootUsage,
  kickScratchLargestDirsRefresh,
  type ScratchLargestDirEntry,
} from "./sessions/scratch-largest-dirs.js";
import { listStaleAsideWorktrees, repoKeysByProjectFromProjects, staleAsideRepoKeysByProject } from "./git/worktrees.js";
import { getCachedOrphanedProjectWorkDirs, kickOrphanedProjectWorkDirsRefresh } from "./sessions/orphaned-project-work-dirs.js";

import { getClaudeSettingsRoutingStatus, type ClaudeSettingsRoutingStatus } from "./pty/claude-settings-routing-scan.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Card 119fd301 — ADJACENT OBSERVATION, recorded but not (yet) worth a code change: this `__dirname` and
 * `deploy-staleness.ts`'s own `path.dirname(distEntryOverride ?? path.join(__dirname, "index.js"))` are
 * TWO INDEPENDENTLY RESOLVED paths that agree only by construction — both compile to the same flat
 * `packages/daemon/dist` today. `distBuiltSha` (read there) vs `processBuiltSha` (captured here) is a
 * comparison BETWEEN them; if the build ever emitted either file into a subdirectory, the two would
 * silently describe different dirs and `distBuiltShaDiffersFromProcess` would fire spuriously or not at
 * all. Worth knowing before "just move this file" looks like a safe, purely-organizational change.
 */

/**
 * Card f26339d7, AMENDMENT 1 — the git commit sha (+ dirty flag) THIS PROCESS is actually executing,
 * captured EXACTLY ONCE, at MODULE LOAD (not at first use — see `deploy-staleness.ts`'s own module doc for
 * why that distinction is the whole point), from this compiled module's OWN directory (`served-status.js`
 * is a sibling of `index.js` in `packages/daemon/dist`, so `__dirname` here IS the daemon's real dist dir
 * in production — no override needed for that part). Node imports this module's code once and never
 * re-reads it off disk again; `build-info.json` is a sidecar to that SAME code and is read with the SAME
 * "once, at load" contract, so these values correctly continue to report the OLD build after a rebuild
 * that lands without a restart, never the new on-disk one.
 * ⚠️ Do NOT wrap this in a function that `buildServedStatus` calls — that would turn it into a per-call
 * FRESH read again and silently reintroduce the exact race this amendment exists to prevent (see
 * `deploy-staleness.ts`'s module doc: a value that can be wrong depending on WHEN it's first read is not a
 * baked signal, it's a race). It must stay a bare top-level assignment, evaluated exactly once, full stop.
 */
const processBuiltInfo = readBuildInfo(__dirname);
let processBuiltSha: string | null = processBuiltInfo.sha;
let processBuiltDirty: boolean | null = processBuiltInfo.dirty;

/** TEST SEAM — a real process re-import isn't available to a unit test the way it is to a genuine
 * restart, so this is the explicit door `deploy-staleness.ts`'s module doc asks for. Production code never
 * calls this. */
export function __setProcessBuiltInfoForTest(sha: string | null, dirty: boolean | null): void {
  processBuiltSha = sha;
  processBuiltDirty = dirty;
}

/**
 * The one production read of `computeDeployStaleness()` that carries the captured
 * `processBuiltSha`/`processBuiltDirty` pair (module-level, captured once above). Every other
 * positional param stays at its real-production default (undefined) — see `computeDeployStaleness`'s
 * own doc for what each of those defaults to.
 *
 * @decision 062fa934 — never add another `computeDeployStaleness()` call site that needs
 * `deploySignatureMismatch`; route it through this function so `buildServedStatus` and
 * `resumeFleetOnBoot` keep reading the identical signal instead of silently drifting apart.
 */
// Card bba7a8ec: SYNC driver — TEST/FIXTURE-ONLY (blocks the event loop on git). No production source file may
// call it; `test/deploy-staleness-sync-driver-test-only-guard.mjs` enforces that. Production uses the Async twin.
export function currentDeployStaleness(): DeployStalenessResult {
  return computeDeployStaleness({ processBuiltSha, processBuiltDirty });
}

/** Async twin of {@link currentDeployStaleness} (same captured pair, same single chokepoint) whose git
 *  reads — ALL of them, conditional ones included — do not block the event loop. The production read:
 *  {@link buildServedStatusAsync}, `SessionService.resolveDeployStalenessAsync` (spawn/boot/stamp paths). */
export function currentDeployStalenessAsync(
  asyncGit?: (repoRoot: string, args: string[]) => Promise<string>,
): Promise<DeployStalenessResult> {
  return computeDeployStalenessAsync({ processBuiltSha, processBuiltDirty, asyncGit });
}

/** Overall budget for the git-backed deploy-staleness measurement inside `buildServedStatusAsync`. Under host
 *  overload canonical git calls were observed at ~200 s; the call must still answer in a few seconds. */
export const DEPLOY_STALENESS_DEADLINE_MS = 4000;

/** Top-level fields of {@link ServedStatus} that could not be measured within the deadline. */
export type UnmeasuredServedField = "deployStaleness";

export interface BuildServedStatusAsyncOptions {
  /** Test seam: overrides {@link DEPLOY_STALENESS_DEADLINE_MS}. */
  deployStalenessDeadlineMs?: number;
  /** Test seam: replaces the async git read of the deploy-staleness computation. */
  asyncGit?: (repoRoot: string, args: string[]) => Promise<string>;
}

export interface ServedStatus {
  /** Fields that could NOT be measured this call (deadline expired). Empty = everything this CALL measures was
   *  measured; the background-walk figures carry their own not-measured shape (`scratchRootBytes: null`). A
   *  field named here carries an explicit `available:false` / could-not-measure shape, never a stale or
   *  fabricated value. */
  unmeasured: UnmeasuredServedField[];
  version: string;
  webBundle: string | null;
  uptimeSeconds: number;
  liveSessionCount: number;
  deployStaleness: DeployStalenessResult;
  skillStoreStaleness: SkillStoreStaleness;
  /** Card bb76b8d8 — the missing git-aware half `skillStoreStaleness` can't give you: does the shipped
   *  asset it compared the store against actually match git HEAD? See `skills/assets-git-status.ts`'s own
   *  module doc for the exact blind spot this closes. */
  skillAssetsGitStatus: SkillAssetsGitStatus;
  /** The three-plus-one legible verdict combining both skill signals above — see
   *  `deriveSkillAssetsSyncState`'s own doc for what each value means. */
  skillAssetsSyncState: SkillAssetsSyncState;
  /**
   * Card 9775559c — the shared per-session scratch root's total on-disk footprint, WARN-only (nothing is
   * ever evicted on account of this; see `scratch-gc.ts`'s own doc for why an evicting cap was rejected).
   * This is the design's BINDING condition satisfied: a ceiling that only ever fired into a log nobody
   * opens was judged a passive notice with zero acted-on precedent on this project — `served_status` (this
   * surface) and `GET /api/deploy-status` are both already read by a Lead/manager checking deploy state,
   * so a breach is visible to a named, already-present reader instead of a line nobody opens.
   */
  scratchRootBytes: number | null;
  /** `scratchRootBytes > SCRATCH_ROOT_WARN_BYTES` — precomputed so a reader doesn't need to import the
   *  constant to know whether the number above is a problem. Null when it cannot be said: not measured yet,
   *  or a truncated partial sum that is still under the ceiling. */
  scratchRootOverCeiling: boolean | null;
  /** The walk hit its entry or time limit: `scratchRootBytes` and `scratchLargestDirs` are partial. */
  scratchRootTruncated: boolean;
  /** When the background walk behind the three fields above finished; null = not measured yet. */
  scratchRootMeasuredAt: string | null;
  /**
   * Card 5eace211 — the shared `PROJECTS_WORK_ROOT`'s total on-disk footprint (every KNOWN project's
   * work dir summed), WARN-only, mirroring `scratchRootBytes`'s own design intent (a Lead/manager already
   * reading this surface is the binding condition, not an evicting cap). UNLIKE `scratchRootBytes`, this
   * is a CACHED figure — never a fresh walk on this read — refreshed in the background by
   * `sessions/project-work-dir-usage.ts`; see that module's own doc for why. May be `0`/stale on the very
   * first read after boot, before the first background refresh has landed.
   */
  projectsWorkRootBytes: number;
  /** True when ANY SINGLE project's own measured bytes exceeds `PROJECT_WORK_DIR_WARN_BYTES` — a
   *  PER-PROJECT check, not a check on the fleet-wide sum above (card 5eace211 Code Review, Decision 6). */
  projectsWorkRootOverCeiling: boolean;
  /** True when the background refresh's walk hit its entry/time cap for at least one project — the
   *  figure above is a genuine partial sum, not necessarily the complete one. */
  projectsWorkRootTruncated: boolean;
  /**
   * Card 1a686bad — the boot sweep's own outcome (see `scratch-gc.ts`'s `ScratchGcSweepOutcome` doc for
   * the full rationale): beside `scratchRootOverCeiling` so a reader can tell "the ceiling fired and the
   * GC is working, nothing currently qualifies" apart from "the ceiling fired and the GC is broken" —
   * previously indistinguishable, since the sweep's result was discarded. `"in-progress"` is a real,
   * honest state (the sweep is fire-and-forget and may still be running when this is read), never
   * fabricated as a completed zero.
   */
  scratchGcSweep: ScratchGcSweepOutcome;
  /**
   * Card 0e701396 — the N=5 largest v4-uuid-shaped scratch dirs, with each one's age and resumability
   * label (`sessions/scratch-largest-dirs.ts`) — the visibility fix for the gap `scratchRootOverCeiling`
   * leaves open: that field says the ROOT is over its ceiling but names no individual dir, so answering
   * "which one" used to cost a human a manual `du -sm` (the investigation phase of this card did exactly
   * that by hand). WARN-only, additive, deletes nothing — same binding posture as `scratchRootBytes`
   * itself. Like `projectsWorkRootBytes`, this is a CACHED figure (never a fresh walk on this read),
   * refreshed in the background by `scratch-largest-dirs.ts`; may be `[]` on the very first read after
   * boot, before the first background refresh has landed — an honest "not computed yet", never fabricated.
   */
  scratchLargestDirs: ScratchLargestDirEntry[];
  /**
   * Card ad34efb5 — renamed-aside stale worktree dirs (`<path>.stale-<ts>`, see
   * `renameWorktreeDirAside`) left under `WORKTREES_DIR`: never auto-deleted, and no session row names
   * them, so nothing else surfaces them. COUNT-ONLY, deliberately — this field is read on every polled
   * `served_status`/`GET /api/deploy-status` call, so it never measures byte totals (that's
   * `GET /api/worktrees/stale-leftovers`, called deliberately) — see `listStaleAsideWorktrees`'s own doc.
   * `oldestStaleSinceMs` is `null` when `count` is 0.
   */
  staleWorktreeLeftovers: { count: number; oldestStaleSinceMs: number | null };
  /**
   * @decision 3b65028c — VISIBILITY ONLY: never add an automatic re-delete/removal sweep for these; that
   * is its own worktree-deletion-class card + Code Review, not an extension of this one. See
   * `sessions/orphaned-project-work-dirs.ts`'s own doc for the full mechanism.
   */
  orphanedProjectWorkDirs: { count: number; entries: { dirName: string }[]; truncated: boolean };
  /**
   * Card 9223fe84 — USER-level claude settings files (`<claude config home>/.claude/settings(.local).json`)
   * carrying `env.ANTHROPIC_*`-style routing keys or an `apiKeyHelper`: they apply to every Loom-spawned
   * session outside the env scrub. KEY NAMES ONLY, never a value. `available:false` (with `reason`) means
   * the boot scan failed or has not landed yet — NEVER read it as clean. Worktree-level files are scanned
   * per spawn and logged only; they are not part of this boot snapshot.
   */
  claudeSettingsRouting: ClaudeSettingsRoutingStatus;
}

/** The `src` of the first `<script type="module">` in a built index.html, or null. Attribute order is not
 *  assumed: vite emits `type` before `src`, but nothing guarantees that. */
function moduleScriptSrc(html: string): string | null {
  for (const tag of html.match(/<script\b[^>]*>/gi) ?? []) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (src) return src[1] ?? null;
  }
  return null;
}

/**
 * The served web bundle's own identity — the entry-chunk filename a browser loading this dist RIGHT NOW
 * would actually run. Null when the dist is absent, mid-rebuild, or its index.html names no module script.
 *
 * @decision e98bf784 — derive this from index.html's own module-script tag, never from a readdir of
 * assets/. Never answer a repeated "is my bundle current?" check via `buildServedStatus` or
 * `GET /api/deploy-status` (git calls and disk reads). Never cache this.
 *
 * A readdir's FIRST `/^index-.*\.js$/` match is not necessarily the file index.html references. Two can
 * coexist — a turbo cache restore that skipped vite's `emptyOutDir` (card 61fa0950, see
 * `scripts/build-npm-package.mjs`'s orphan guard), or a future code-split chunk whose source is named
 * `index.*` — and picking the wrong one pins every tab to a notice that Reload can never clear.
 *
 * `build-npm-package.mjs` deliberately prefers the vite manifest over "a regex scrape of index.html",
 * which is the opposite choice to this one; it is not in conflict. That guard needs EVERY emitted file
 * (so it must see dynamic-import chunks index.html never names); this needs EXACTLY the entry a tab runs,
 * which is precisely what index.html names and all a tab can observe about itself. Reading the same file
 * the browser reads is what makes the two sides comparable by construction rather than by coincidence.
 *
 * No `/^index-.*\.js$/` shape filter here on purpose: this reports what is SERVED, whatever vite names it.
 * The consumer applies its own shape gate (`packages/web/src/lib/newBuild.ts`), so a naming change
 * degrades to "no notice" rather than to a wrong one.
 */
export function currentWebBundle(): string | null {
  try {
    const html = fs.readFileSync(path.join(resolveWebDistDir(), "index.html"), "utf8");
    const src = moduleScriptSrc(html);
    if (!src) return null;
    return src.split("/").pop() || null;
  } catch {
    return null; // dist not built, or index.html missing mid-rebuild
  }
}

/**
 * Card f26339d7 — the SINGLE shared composition behind BOTH ways this daemon's own "what am I serving
 * right now" signal is surfaced: the agent-facing MCP tool `served_status` (mcp/orchestration.ts) and the
 * plain, unprivileged, loopback `GET /api/deploy-status` route (gateway/server.ts). A signal readable only
 * from inside an agent session can't be used to check the daemon from OUTSIDE it — exactly the position
 * you're in when the daemon itself is what's under suspicion — so this needs both surfaces, and they must
 * return byte-identical payloads by construction, not by two hand-maintained copies staying in sync by
 * discipline. Both call sites pass their own `db` handle; nothing here is session- or request-scoped.
 */
export function buildServedStatus(db: Db): ServedStatus {
  return composeServedStatus(db, currentDeployStaleness());
}

/** The request-serving twin: identical payload, but the deploy-staleness git history reads run without
 *  blocking the event loop. The REST route and the MCP `served_status` handler call THIS one; the sync
 *  {@link buildServedStatus} is the TEST/FIXTURE-ONLY sync form (card bba7a8ec). */
export async function buildServedStatusAsync(db: Db, opts: BuildServedStatusAsyncOptions = {}): Promise<ServedStatus> {
  const deadlineMs = opts.deployStalenessDeadlineMs ?? DEPLOY_STALENESS_DEADLINE_MS;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = Symbol("deadline");
  const deadline = new Promise<typeof timedOut>((resolve) => {
    timer = setTimeout(() => resolve(timedOut), deadlineMs);
  });
  try {
    const r = await Promise.race([currentDeployStalenessAsync(opts.asyncGit), deadline]);
    if (r === timedOut) {
      // The in-flight git reads keep running to their own per-read ceiling; swallow their late outcome.
      return composeServedStatus(
        db,
        deployStalenessDeadlineExceeded(deadlineMs, { processBuiltSha, processBuiltDirty }),
        ["deployStaleness"],
      );
    }
    return composeServedStatus(db, r, []);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function composeServedStatus(db: Db, deployStaleness: DeployStalenessResult, unmeasured: UnmeasuredServedField[] = []): ServedStatus {
  const webBundle = currentWebBundle();
  const liveSessionCount = db.listAllSessions().filter((s) => s.processState === "live").length;
  const storeStaleness = skillStoreStaleness();
  const assetsGitStatus = skillAssetsGitStatus();
  // @decision c62544fa — cached figures only: this function runs on the event loop, so it never walks the
  // scratch root itself. The kick below starts an async walk and returns before it reads anything.
  const scratchRoot = getCachedScratchRootUsage();
  // Card 0e701396 — cached read + background kick, same discipline as projectsWorkRootUsage just below.
  // `classifyScratchDirResumability` (called only inside the background refresh) needs `db.getSession`, so
  // degrade (skip the kick, keep whatever's cached) for a partial test stub missing it.
  const scratchLargestDirs = getCachedScratchLargestDirs();
  if (typeof db.getSession === "function") {
    kickScratchLargestDirsRefresh(db);
  }
  // Card 5eace211 Code Review: NEVER a fresh walk here — this read is synchronous and the walk must not
  // block the event loop. Always the last-cached figure (possibly stale, possibly the all-zero initial
  // value before the first background refresh has ever landed); same degrade-on-partial-stub guard as
  // staleAside below, since a partial test stub's listAllProjects/listArchivedProjects would otherwise
  // make the background refresh warn on every call for no reason.
  const projectsWorkRootUsage = getCachedProjectsWorkRootUsage();
  if (typeof db.listAllProjects === "function" && typeof db.listArchivedProjects === "function") {
    kickProjectsWorkRootUsageRefresh(db);
  }
  // Card ad34efb5 — cheap, bounded, byte-free readdir (never measureDirSize here; see
  // listStaleAsideWorktrees's own doc) even though this whole function is called on every polled read.
  // Degrades to primary-axis-only (never throws) when `db` is a partial test stub missing
  // listAllProjects/listArchivedProjects — this function's only other `db` read (`listAllSessions` above)
  // is already the sole method some real callers' stubs implement (e.g. served-status-process-sha.mjs).
  // Card ad34efb5 round 2 (Minor): narrowed from a blanket catch (which silently swallowed a REAL
  // production DB error as a silent undercount) to the ONE case that's actually expected here — a
  // partial stub missing either method. A genuine error from a real Db now warns instead of vanishing.
  let repoKeysByProject: ReturnType<typeof repoKeysByProjectFromProjects> | undefined;
  if (typeof db.listAllProjects === "function" && typeof db.listArchivedProjects === "function") {
    try {
      repoKeysByProject = staleAsideRepoKeysByProject(db);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(`[served-status] stale-aside registry read failed — degrading to primary-axis-only this read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const staleAside = listStaleAsideWorktrees(WORKTREES_DIR, repoKeysByProject);
  // Card 3b65028c — same cached/background-refreshed discipline as projectsWorkRootUsage/scratchLargestDirs
  // above: NEVER a fresh scan on this read. Degrades on the same partial-stub guard as those two siblings.
  const orphanedProjectWorkDirs = getCachedOrphanedProjectWorkDirs();
  if (typeof db.listAllProjects === "function" && typeof db.listArchivedProjects === "function") {
    kickOrphanedProjectWorkDirsRefresh(db);
  }
  return {
    unmeasured,
    version: loomVersion(),
    webBundle,
    uptimeSeconds: Math.round(process.uptime()),
    liveSessionCount,
    // Card f26339d7, AMENDMENT 1 / card 062fa934 — `currentDeployStaleness()` reads the SAME
    // module-level, captured-ONCE `processBuiltSha`/`processBuiltDirty` above; see its own doc.
    deployStaleness,
    skillStoreStaleness: storeStaleness,
    // Card bb76b8d8 — both fresh, uncached reads (same discipline as every other field here).
    skillAssetsGitStatus: assetsGitStatus,
    skillAssetsSyncState: deriveSkillAssetsSyncState(storeStaleness, assetsGitStatus),
    scratchRootBytes: scratchRoot.bytes,
    scratchRootOverCeiling: scratchRoot.bytes === null ? null
      : scratchRoot.bytes > SCRATCH_ROOT_WARN_BYTES ? true : scratchRoot.truncated ? null : false,
    scratchRootTruncated: scratchRoot.truncated,
    scratchRootMeasuredAt: scratchRoot.measuredAt,
    projectsWorkRootBytes: projectsWorkRootUsage.bytes,
    projectsWorkRootOverCeiling: projectsWorkRootUsage.overCeiling,
    projectsWorkRootTruncated: projectsWorkRootUsage.truncated,
    scratchGcSweep: getBootScratchGcSweepOutcome(),
    scratchLargestDirs,
    staleWorktreeLeftovers: {
      count: staleAside.length,
      oldestStaleSinceMs: staleAside.length ? Math.min(...staleAside.map((e) => e.staleSinceMs)) : null,
    },
    orphanedProjectWorkDirs: {
      count: orphanedProjectWorkDirs.count,
      entries: orphanedProjectWorkDirs.entries,
      truncated: orphanedProjectWorkDirs.truncated,
    },
    claudeSettingsRouting: getClaudeSettingsRoutingStatus(),
  };
}
