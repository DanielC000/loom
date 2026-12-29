import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import chokidar, { type FSWatcher } from "chokidar";
import type { SimpleGit, SimpleGitOptions } from "simple-git";
import type { Db } from "../db.js";
import { LOOM_HOME, WORKTREES_DIR } from "../paths.js";
import { validateVaultPath, isUnsafeToCanonicalize, canonicalizeForContainment } from "../projects/vault-path.js";
import { comparisonKey } from "../projects/repos.js";
import { withTimeout, boundedSimpleGit, localReadGitEnv, readOnlyGitEnv, isNotAGitRepositoryError, stripRepoLocationEnv, deleteEnvKeys, killableCanonicalRaw, treeDeathUnconfirmed, resolveGitBinaryForSpawn, FALLBACK_GIT_IDENTITY, resolveGitIdentityFallbackArgs, buildGitIdentityFallbackEnv, isGitIdentityUnresolvedError } from "../git/bounded.js";
import { assertRepoNotQuarantined, enterMergeQuarantine, clearMergeQuarantineByToken, unconfirmedKillReason } from "../git/merge-quarantine.js";
import { isSharedVaultRoot, canonicalSharedRootKey } from "./shared-roots.js";
import { judgeRepoConfig, parseConfigListing, repoConfigRefusalText, REPO_CONFIG_LIST_ARGS } from "./repo-config.js";
import { HOOK_EVENTS_OFF, NO_NETWORK_CONFIG, withoutNetwork } from "../git/no-programs.js";
import {
  gitlinks, unmovedRepos, stageArgsAround, stagedArgs, CHANGED_ARGS,
  HEAD_ARGS, MERGE_HEAD_ARGS, NESTED_LIST_ARGS, NESTED_STATUS_FLAG, UNMERGED_ARGS,
} from "./nested-repos.js";
import { packVault } from "./pack.js";
import { findDotGitRoot, locateDotGit, dotGitSteps, deniedOnlyByBareSteps, judge, judgeNow, ASK_NOW_TIMEOUT_MS, quoteInertPath, inertText, redirectRemedy, samePathOnDisk, compareOnDisk, atOrUnderOnDisk, DiskView, plainCommonDir, commonDirOf, otherCommonDir, type CommonDirAnswer, lostWorktreeHead,untrustedToplevelText,type GitAsk, type Judging, type Sameness } from "../git/toplevel.js";
import { HOOK_OUTPUT_TAIL, maskedLine, shownLine, shownTail } from "../git/shown-text.js";
import { readBoundedRegularFileSync, writeNewFileExclusiveSync, type RegularFileRefusal } from "../fs-bounded-read.js";
import { canonicalRepoLockKey, withCanonicalIndexLock, RepoQuarantinedError, CanonicalIndexLockPresentError, resolveGitToplevelSync, readGitPointerFileSync } from "../git/repo-lock.js";

/**
 * Default oversized-file threshold for auto-commit (card 614dfbef, origin finding 4ae8a3c9): a vault was
 * observed committing >100MB blobs (two ~2.7GB) via `loom: auto-commit`, permanently wedging the vault's
 * GitHub backup (GitHub hard-rejects any push containing a >100MB object). 95MB leaves headroom below
 * that hard limit for git's own object-format overhead. Overridable via `commitVault`'s `opts.maxFileBytes`
 * (tests use a tiny value — writing a real 95MB fixture file per test run would be slow and wasteful).
 *
 * Exported so `git/writer.ts` can size its OWN staged-file warning (finding 2 of card 237d1899) off the
 * SAME number rather than a second hardcoded copy — see that file's `commit()` for why the two paths
 * react differently (unstage-silently here vs. warn-not-refuse there) despite sharing this threshold.
 */
export const DEFAULT_MAX_VAULT_FILE_BYTES = 95 * 1024 * 1024;

export function humanBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** @decision 509716cc — never leave a new plumbing-tier git call in this module unbounded; route it
 *  through boundedVaultGit with this ceiling. An unbounded hang here previously blocked the whole
 *  daemon's post-restart fleet resume, invisibly (HTTP stays up).
 *
 *  Exported (card 347b3584 round 2) so graceful-teardown.ts can DERIVE its own shutdown-cleanup step
 *  budget from this real bound rather than copying the number. */
export const VAULT_GIT_OP_TIMEOUT_MS = 15_000;

/** @decision 816f0056 — never tighten this ceiling to match VAULT_GIT_OP_TIMEOUT_MS or git checkout's
 *  15s bound — the goal is "no infinite hang," not "fail fast"; a tight bound converts a slow-but-working
 *  flush into a guaranteed, silent commit-drop (sized off a measured ~11.6s git add -A on a 20k-file vault).
 *
 *  Exported (card 347b3584 round 2) — see VAULT_GIT_OP_TIMEOUT_MS's own doc just above for why. */
export const VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS = 5 * 60_000;
/** The most `flushSync` can spend asking git which repository it may write (each call has the short
 *  `ASK_NOW_TIMEOUT_MS` limit): for a vault refused earlier, is-inside, toplevel, the submodule setting, two
 *  more settings or the common dir, and `init`; then the submodule setting, the common dir and, before the
 *  commit, the submodule setting again. Each of those three judgements also asks `refStorage` of a config
 *  that mentions it. Each of the three also lists the repository's config and its index, and asks the common
 *  dir for a config that sets `lfs.storage`. */
export const VAULT_FLUSH_JUDGE_BUDGET_MS = 21 * ASK_NOW_TIMEOUT_MS;

/** @decision 227d9f0b — never copy this as a raw ms literal; always derive from the imported
 *  VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS, and never lower the margin — see the decision record. */
const VAULT_LOCK_STALE_THRESHOLD_MS = VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS * 3;

/** One stale-lock detection result — see {@link detectStaleVaultLock}. */
export interface StaleVaultLockInfo {
  lockPath: string;
  ageMs: number;
  mtimeMs: number;
}

/**
 * Stat-only, locale-independent primary detector for a stale `.git/index.lock`: reads the lock file's own
 * `mtime` directly off disk, never a git error message. `root` is the resolved governing repo root (the
 * same value `commitVault`/`flushSync` already operate on).
 *
 * NOT every vault repo is a plain repo: `root` may be a linked git WORKTREE, whose `.git` is a FILE (a
 * `gitdir: <path>` pointer), not a directory — its own `index.lock` lives in the PRIVATE gitdir that
 * pointer names, never under `<root>/.git/`. Resolved via {@link resolveLeaseGitDir} (the SAME
 * gitfile-aware resolution the pause lease already uses), never a direct `path.join(root, ".git", …)`.
 * @decision 227d9f0b — see the decision record's round-2 section for why the old direct-join form
 *  silently never found a worktree vault's real lock at all.
 *
 * No git dir resolvable at all (not a repo, per {@link resolveLeaseGitDir}) → nothing to detect, `null`.
 * No lock file at all → not stale (the common case, `null`). A lock present but younger than
 * `opts.thresholdMs` → also not stale: a real, still-progressing `git add -A`/commit on a large or
 * network-backed vault legitimately holds it for up to {@link VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS}.
 *
 * @decision 227d9f0b — never message-classify the git error as the primary signal here (needs a locale
 *  pin this module's add/commit calls don't carry) — see the decision record.
 */
export function detectStaleVaultLock(
  root: string,
  opts?: { thresholdMs?: number; nowMs?: number },
): StaleVaultLockInfo | null {
  const gitDir = resolveLeaseGitDir(root);
  if (!gitDir) return null;
  const lockPath = path.join(gitDir, "index.lock");
  let stat: fs.Stats;
  try { stat = fs.statSync(lockPath); } catch { return null; }
  const threshold = opts?.thresholdMs ?? VAULT_LOCK_STALE_THRESHOLD_MS;
  const now = opts?.nowMs ?? Date.now();
  const ageMs = now - stat.mtimeMs;
  if (ageMs < threshold) return null;
  return { lockPath, ageMs, mtimeMs: stat.mtimeMs };
}

/**
 * Locale-sensitive (English-only git fatal text), measured verbatim against this host's real git:
 * "fatal: Unable to create '<path>/index.lock': File exists." Annotates a filed alert's
 * `detail.corroboratedByMessage` for a human reading it.
 *
 * @decision 227d9f0b — SECONDARY corroborator only; never gate detection on this — see the decision record.
 */
const STALE_LOCK_MESSAGE_RE = /Unable to create '[^']*index\.lock':\s*File exists\.?/i;

function staleLockMessageCorroborates(err: unknown): boolean {
  return err instanceof Error && STALE_LOCK_MESSAGE_RE.test(err.message);
}

/**
 * Rate-limit `commitVault`'s own "skipping — canonical_index_lock_present" console.warn (card `e7a88047`,
 * follow-up to `62c4953a`). A merge-eligible vault held behind a genuinely-held lock gets this warn once
 * per debounced auto-commit retry (as often as every few seconds under active editing) for as long as the
 * lock persists — unlike {@link maybeAlertStaleVaultLock}'s own durable alert, which already dedupes by
 * the lock's mtime, this is a plain per-process console line with no dedupe at all. Keyed on `vaultPath`
 * (not the lock's mtime) — this only throttles LOG VOLUME, it is not a correctness signal.
 */
const INDEX_LOCK_WARN_RATE_LIMIT_MS = 60_000;
const lastIndexLockPresentWarnAt = new Map<string, number>();

function shouldWarnIndexLockPresent(vaultPath: string, nowMs = Date.now()): boolean {
  const last = lastIndexLockPresentWarnAt.get(vaultPath);
  if (last !== undefined && nowMs - last < INDEX_LOCK_WARN_RATE_LIMIT_MS) return false;
  lastIndexLockPresentWarnAt.set(vaultPath, nowMs);
  return true;
}

/** Marker filename for {@link maybeAlertStaleVaultLock}'s on-disk dedupe — same `.git/`-scoped-file
 *  convention as the pause lease / push-outcome record below (chokidar-ignored, never git-tracked). */
const VAULT_LOCK_ALERT_MARKER_FILENAME = "loom-vault-lock-alert.json";

/** The marker path for an already-resolved real git dir (round 2) — mirrors {@link pauseLeasePath}; both
 *  {@link maybeAlertStaleVaultLock} and its clear-side twin below build it from the SAME resolved dir. */
function vaultLockAlertMarkerPath(gitDir: string): string {
  return path.join(gitDir, VAULT_LOCK_ALERT_MARKER_FILENAME);
}

/**
 * Detect + (at most once per distinct lock instance) file a durable, owner-visible
 * `vault_index_lock_stale` orchestration event naming the repo, the lock's age, and the exact human
 * removal command. Dedupe is keyed on the lock file's OWN mtime, persisted in a small marker file next to
 * the real git dir (round 2: {@link resolveLeaseGitDir}, not a direct `<commitPath>/.git` join — see
 * {@link detectStaleVaultLock}'s own doc) — a 5s-debounced auto-commit retry storm (or a 30-minute watcher
 * tick) against the SAME still-stuck lock only files ONE event; a genuinely NEW lock instance (a different
 * mtime) re-fires.
 *
 * The marker is written ONLY after `appendEvent` itself SUCCEEDS, and ONLY when `lockAlert.db` is set —
 * see the decision record's round-2 section for why the round-1 unconditional write could silence a
 * genuinely stuck lock forever.
 * @decision 227d9f0b — never write the marker before a successful appendEvent; a failed/absent write must
 *  leave no marker, so the next tick/commit/flush retries filing the event from scratch.
 *
 * Best-effort throughout: a marker read/write fault or a failed `appendEvent` never throws into any of
 * this function's callers (`VaultVersioner.commit()`'s swallow, `flushSync()`'s warn path, and the
 * proactive `VaultPushStatusWatcher` tick).
 *
 * `lockAlert.db` absent (every pre-existing `VaultVersioner`/`VaultPushStatusWatcher` construction) →
 * detection still runs (so a test can assert on the return value) but no event is filed and no marker is
 * written — matches this module's established "optional dep, silent no-op when absent" posture.
 *
 * @decision 227d9f0b — never add auto-removal gated on this detector — see the decision record for why
 *  no sound Windows liveness proof exists for this today.
 */
export function maybeAlertStaleVaultLock(
  commitPath: string,
  lockAlert: { db?: Pick<Db, "appendEvent">; projectId?: string },
  err?: unknown,
): StaleVaultLockInfo | null {
  let info: StaleVaultLockInfo | null;
  try { info = detectStaleVaultLock(commitPath); } catch { return null; }
  if (!info) return null;
  const gitDir = resolveLeaseGitDir(commitPath);
  if (!gitDir) return info; // detectStaleVaultLock just resolved one — defensive only, should not happen
  const markerPath = vaultLockAlertMarkerPath(gitDir);
  try {
    const prev = JSON.parse(fs.readFileSync(markerPath, "utf8")) as { lockMtimeMs?: number };
    if (prev?.lockMtimeMs === info.mtimeMs) return info; // already alerted for this exact lock instance
  } catch { /* no marker yet, or unreadable — proceed to alert */ }
  if (lockAlert.db) {
    const command = process.platform === "win32"
      ? `Remove-Item -Force "${info.lockPath}"`
      : `rm -f "${info.lockPath}"`;
    try {
      lockAlert.db.appendEvent({
        id: randomUUID(),
        ts: new Date().toISOString(),
        managerSessionId: "",
        kind: "vault_index_lock_stale",
        detail: {
          ...(lockAlert.projectId ? { projectId: lockAlert.projectId } : {}),
          repoPath: commitPath,
          lockPath: info.lockPath,
          ageMs: info.ageMs,
          command,
          caveat: "Make sure no editor or git GUI is actually mid-operation on this repo before removing the lock.",
          ...(staleLockMessageCorroborates(err) ? { corroboratedByMessage: true } : {}),
        },
      });
      // @decision 227d9f0b — mark this lock instance "alerted" only once the durable write lands; a
      // throw here skips straight to the catch below, writing no marker, so the next call retries.
      try {
        fs.writeFileSync(markerPath, JSON.stringify({ lockMtimeMs: info.mtimeMs, notifiedAt: new Date().toISOString() }));
      } catch { /* best-effort */ }
    } catch { /* best-effort — never let a failed audit write break the caller's own flow */ }
  }
  return info;
}

/**
 * The CLEAR half of {@link maybeAlertStaleVaultLock} (card 227d9f0b round 2): once a repo's marker is
 * present AND its lock has since disappeared, files a paired `vault_index_lock_cleared` event and removes
 * the marker — mirroring the `claude_boot_dialog_stuck`/`_resolved` pairing; see the decision record's
 * round-2 section for the full "no marker"/"still stuck"/"no db" no-op cases and why removal is gated on
 * the append succeeding first. Runs ONLY from {@link VaultPushStatusWatcher.tick} — never from
 * `commit()`/`flushSync()`, which never observe a clear on their own failure path. Never throws.
 */
function maybeClearStaleVaultLockAlert(
  commitPath: string,
  lockAlert: { db?: Pick<Db, "appendEvent">; projectId?: string },
): void {
  if (!lockAlert.db) return;
  try {
    const gitDir = resolveLeaseGitDir(commitPath);
    if (!gitDir) return;
    const markerPath = vaultLockAlertMarkerPath(gitDir);
    if (!fs.existsSync(markerPath)) return; // nothing was ever alerted here — nothing to clear
    if (fs.existsSync(path.join(gitDir, "index.lock"))) return; // still stuck — not cleared yet
    lockAlert.db.appendEvent({
      id: randomUUID(),
      ts: new Date().toISOString(),
      managerSessionId: "",
      kind: "vault_index_lock_cleared",
      detail: {
        ...(lockAlert.projectId ? { projectId: lockAlert.projectId } : {}),
        repoPath: commitPath,
      },
    });
    fs.rmSync(markerPath);
  } catch { /* best-effort — never let a failed clear-check break the caller's own flow */ }
}

/**
 * `maxBuffer` for all three of `flushSync`'s `execSync` calls (card 816f0056 review round 2, finding 1).
 * Node's 1 MiB default covers combined stdout+stderr, and `git add -A` emits ONE "LF will be replaced by
 * CRLF" warning line to stderr PER FILE when `core.autocrlf=true` — the Git-for-Windows installer
 * default. Measured with the exact options this file uses: 8,000 files OK; 12,000 files → ENOBUFS +
 * SIGTERM at 1,048,645 bytes of stderr → throws → the existing `catch` → a SILENTLY DROPPED commit on an
 * ORDINARY ~10k-note Obsidian vault — precisely the large-vault data-loss failure
 * {@link VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS} exists to prevent, just via a different option on the SAME
 * calls. `git status --porcelain`'s stdout was separately measured at ~290KB on a first-ever 20k-file
 * flush (~1 MiB at ~70k files), so it needs headroom too, not only the two working-tree calls. 100MB is
 * a one-shot allocation on a rare shutdown-only path — cheap insurance, not a resource concern.
 */
const VAULT_FLUSH_MAX_BUFFER_BYTES = 100 * 1024 * 1024;

/**
 * The git method surface {@link boundedVaultGit} exposes: the plumbing methods this module's
 * OTHER bounded call sites use (`checkIsRepo`/`revparse`/`init`/`raw`) UNION the three working-tree
 * methods `commitVault` needs (`add`/`status`/`commit` — card 54b839c5). One shared Pick so
 * `commitVault` reuses the SAME bounding seam as every other call site in this file instead of a
 * second bounding mechanism.
 */
export type BoundedVaultGit = Pick<SimpleGit, "checkIsRepo" | "revparse" | "init" | "raw" | "add" | "status" | "commit">;

/**
 * Injectable seam mirroring git/worktrees.ts's `BoundedGitDeps` — lets a test simulate a hanging git
 * child with a tiny budget and assert a call returns within the window instead of hanging forever.
 * `gitFactory` defaults to a simpleGit whose `block` timeout kills a no-output (hung) child; `timeoutMs`
 * bounds both that block timeout and the {@link withTimeout} race. Real callers never pass this.
 */
export interface VaultGitDeps {
  /** `env` (added card 306dd105) is OPTIONAL and ONLY ever carries what {@link messageClassifiedProbeEnv}
   *  builds for a message-classified discovery probe: a locale pin PLUS ambient repo-location env
   *  stripped — never a `GIT_DIR`/`GIT_WORK_TREE` *pin* (see {@link boundedVaultGit}'s own doc for why
   *  those never belong here as a pin). A factory that ignores the third argument (every pre-existing
   *  test factory) behaves exactly as before. */
  gitFactory?: (repoPath: string, blockTimeoutMs: number, env?: Record<string, string | undefined>) => BoundedVaultGit;
  timeoutMs?: number;
  /**
   * Test-only, `flushSync`-specific override for its `git add -A` call, INDEPENDENT of `timeoutMs` /
   * {@link flushCommitTimeoutMs} (card 816f0056 review round 2, finding 7 — `timeoutMs` alone collapses
   * BOTH working-tree calls onto one injected value, so a test could never tell "add and commit share a
   * timeout" apart from "they're bound independently", and a bug that swapped which production constant
   * backs which call would go undetected). Lets a test set a LARGE `add` bound alongside a TINY `commit`
   * bound (or vice versa) to prove the two are genuinely separate code paths. Falls back to `timeoutMs`,
   * then {@link VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS}, when unset — real callers never pass this.
   */
  flushAddTimeoutMs?: number;
  /** Test-only, `flushSync`-specific override for its `git commit` call — see {@link flushAddTimeoutMs}.
   *  Real callers never pass this. */
  flushCommitTimeoutMs?: number;
  /** Test-only override for `flushSync`'s git-invoking function (normally `execFileSync`). See the
   *  decision comment at `flushSync`'s own call sites (card ffe98495) for why this exists and how a test
   *  uses it. Real callers never pass this. */
  flushExecFileSyncImpl?: typeof execFileSync;
  /** @decision 2267e8fa — TEST SEAM ONLY, a DIFFERENT seam than `gitFactory` above — overrides the async
   *  identity probe's own git construction (see `identityProbeVaultGit` below). Production never sets this. */
  identityProbeGitFactory?: (cwd: string, timeoutMs: number, env: Record<string, string | undefined>) => Pick<SimpleGit, "raw">;
}

/** @decision 54b839c5 — never re-add a `.env({ GIT_TERMINAL_PROMPT: "0" })` override here: tried and
 *  reverted — it throws on an ambient GIT_EDITOR/PAGER var, and `.env()` replaces rather than merges the
 *  whole child env, breaking config-path passthrough; moot anyway since commitVault never touches the network. */

/**
 * `os.devNull` (never a fresh `mkdtemp`'d dir): a `<devNull>/<hookname>` path can never exist, so git's
 * `find_hook()` always reports "no such hook" — structurally, not just typically. Mirrors
 * `git/worktrees.ts`'s `AUTOCOMMIT_HOOKS_PATH` (see that constant's own doc for the fuller threat-model
 * reasoning against a background process racing a fresh tmp dir); the two are independent copies rather
 * than a shared import to keep this leaf module's dependency surface unchanged.
 *
 * @decision ffe98495 — never apply `core.hooksPath`/`core.fsmonitor` to only the commit call — pin both
 *  on EVERY vault git call via `boundedVaultGit`, and never drop `--no-verify` from `commitVault`'s own
 *  commit calls as if the hooksPath override alone were sufficient.
 */
const VAULT_GIT_SAFETY_HOOKS_PATH = os.devNull;
/** @decision ffe98495 — never scope `commit.gpgsign=false`/`safe.bareRepository=explicit` to only the
 *  commit branch; they belong here, unconditionally, same as hooksPath/fsmonitor. Vault commits are
 *  automated notes snapshots — gpgsign is FORCED off, not merely left at its default. */
const VAULT_GIT_BASE_CONFIG: string[] = [
  `core.hooksPath=${VAULT_GIT_SAFETY_HOOKS_PATH}`,
  "core.fsmonitor=false",
  "commit.gpgsign=false",
  "safe.bareRepository=explicit",
  // @decision 81ed9147 — `core.hooksPath` does not stop a config-based hook (`hook.<name>.command`): keep
  //  these AND the by-name switches of `judgeRepoConfig`; git 2.54 ignores the per-event form.
  ...HOOK_EVENTS_OFF,
  // @decision 81ed9147 — `git commit` replays recorded conflict resolutions through a repository's own
  //  merge driver.
  "rerere.enabled=false",
  ...NO_NETWORK_CONFIG,
];
// @decision 81ed9147 — every vault git call keeps BOTH: git's own cleanup deletes and writes through links in
//  the git folder and runs repository settings. Only `vault/pack.ts`'s call goes without them.
const VAULT_GIT_SAFETY_CONFIG: string[] = [...VAULT_GIT_BASE_CONFIG, "gc.auto=0", "maintenance.auto=false"];
const VAULT_GIT_SAFETY_UNSAFE: SimpleGitOptions["unsafe"] = { allowUnsafeHooksPath: true, allowUnsafeFsMonitor: true };
/** The `-c` argv form of {@link VAULT_GIT_SAFETY_CONFIG}, for `flushSync`'s raw `execFileSync("git", […])`
 *  spawns — it never goes through `boundedSimpleGit`, so it cannot pick up that constant's `config`
 *  option and must carry these `-c` flags itself, on every one of its own git invocations. */
const VAULT_GIT_SAFETY_ARGS: string[] = VAULT_GIT_SAFETY_CONFIG.flatMap((c) => ["-c", c]);

/** Build the bounded git instance + resolve the timeout for one vault-versioner op, applying the seam's
 *  defaults. No `.env()` override BY DEFAULT (see the doc immediately above for why — card 54b839c5); an
 *  explicit `env` is accepted (card 306dd105 round 2) ONLY for a caller that needs to pin something
 *  LOCALE-only (never `GIT_DIR`/`GIT_WORK_TREE` — see {@link messageClassifiedProbeEnv}'s own doc) on top
 *  of this plain discovery instance. Every REAL (non-test-injected) instance carries {@link
 *  VAULT_GIT_SAFETY_CONFIG} — see that constant's own doc.
 *
 * **DISCOVERY ONLY** — never repo-pinned (no `GIT_DIR`/`GIT_WORK_TREE`): a caller resolving whether
 * `repoPath` IS a repo, or discovering its governing root via upward search (`resolveVaultRepoContext`,
 * `commitVault`'s own pre-commit "externally managed" check), NEEDS git's normal cwd-based discovery to
 * work — see {@link boundedVaultGitAtConfirmedRoot} for the pinned variant used once a call site has
 * already confirmed which repo it means to act on. */
function boundedVaultGit(
  repoPath: string,
  deps: VaultGitDeps,
  env?: Record<string, string | undefined>,
): { git: BoundedVaultGit; timeoutMs: number } {
  const timeoutMs = deps.timeoutMs ?? VAULT_GIT_OP_TIMEOUT_MS;
  const git = deps.gitFactory
    ? deps.gitFactory(repoPath, timeoutMs, env)
    : boundedSimpleGit(repoPath, timeoutMs, env ?? withoutNetwork(localReadGitEnv(process.env, {})), undefined, VAULT_GIT_SAFETY_UNSAFE, VAULT_GIT_SAFETY_CONFIG);
  return { git, timeoutMs };
}

/** @decision 306dd105 — pin LC_ALL=C/LANGUAGE=C (an unpinned host locale defeats isNotAGitRepositoryError's
 *  English-only match) and STRIP (never pin) ambient repo-location env, so this unpinned discovery probe
 *  can't be silently redirected at a different repo. See the decision record's "Round 3". */
function messageClassifiedProbeEnv(): Record<string, string | undefined> {
  const env = localReadGitEnv(process.env, { LC_ALL: "C", LANGUAGE: "C" });
  stripRepoLocationEnv(env);
  return withoutNetwork(env);
}

/**
 * The `GIT_DIR`/`GIT_WORK_TREE`-pinned env for a confirmed vault repo root, shared by {@link
 * boundedVaultGitAtConfirmedRoot} and (card bf11ac3f) the kill-confirmed add/commit path in `commitVault`'s
 * merge-eligible branch — ONE place builds this pin so both stay byte-identical on it. See
 * {@link boundedVaultGitAtConfirmedRoot}'s own doc for why it also strips the transport env-var family.
 */
function pinnedVaultGitEnv(confirmedRoot: string): Record<string, string | undefined> {
  // No call in this module pushes or fetches: a push for the owner goes through `git/writer.ts`.
  return withoutNetwork(readOnlyGitEnv(process.env, {
    GIT_DIR: path.join(confirmedRoot, ".git"),
    GIT_WORK_TREE: confirmedRoot,
  }));
}

/** @decision 2267e8fa — `resolveGitIdentityFallbackArgs`'s `makeProbeGit` for `commitVault`. Never reuse
 *  `commitVault`'s own `pinnedGit` instance for this — mutating its env via `.env()` would replace it
 *  wholesale (see `resolveGitIdentityFallbackArgs`'s own doc) and corrupt the pin the real commit needs. */
function identityProbeVaultGit(
  cwd: string, timeoutMs: number, env: Record<string, string | undefined>,
): Pick<SimpleGit, "raw"> {
  return boundedSimpleGit(cwd, timeoutMs, env, undefined, VAULT_GIT_SAFETY_UNSAFE, VAULT_GIT_SAFETY_CONFIG);
}

/**
 * The REPO-PINNED sibling of {@link boundedVaultGit}: same safety config/unsafe-opt-ins, PLUS
 * `GIT_DIR`/`GIT_WORK_TREE` pinned to `confirmedRoot` via `localReadGitEnv` (which also strips the
 * transport env-var family — `GIT_ASKPASS`/`SSH_ASKPASS`/etc — so an ambiently-set one on the daemon host
 * can't make simple-git throw "unsafe" the moment this becomes an EXPLICIT env; vault commits never touch
 * a remote, so those keys can never matter here regardless).
 *
 * @decision ffe98495 — call this ONLY once `confirmedRoot` IS (or is about to become, via `git init`) the
 *  actual repo root — pinning `GIT_DIR` before that is confirmed disables git's own upward discovery and
 *  silently misbehaves; see `commitVault`'s own call site for the required ordering.
 */
function boundedVaultGitAtConfirmedRoot(
  confirmedRoot: string,
  deps: VaultGitDeps,
  hookOff: string[] = [],
): { git: BoundedVaultGit; timeoutMs: number } {
  const timeoutMs = deps.timeoutMs ?? VAULT_GIT_OP_TIMEOUT_MS;
  const pinnedEnv = pinnedVaultGitEnv(confirmedRoot);
  const makeGit = deps.gitFactory
    ?? ((p, ms) => boundedSimpleGit(p, ms, pinnedEnv, undefined, VAULT_GIT_SAFETY_UNSAFE, [...VAULT_GIT_SAFETY_CONFIG, ...hookOff]));
  return { git: makeGit(confirmedRoot, timeoutMs), timeoutMs };
}

/** The one call that leaves git's cleanup on, after {@link commitVault} committed. Never from `flushSync`:
 *  a shutdown does not wait for a repack. A worktree on an unplugged drive must keep its git data. */
async function packAfterCommit(confirmedRoot: string, hookOff: string[], deps: VaultGitDeps): Promise<void> {
  const env = pinnedVaultGitEnv(confirmedRoot);
  deleteEnvKeys(env, ["GIT_CONFIG"]);
  const timeoutMs = deps.timeoutMs ?? VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS;
  const config = [...VAULT_GIT_BASE_CONFIG, ...hookOff, "gc.worktreePruneExpire=never"];
  await packVault(confirmedRoot, (args) => {
    const git = deps.gitFactory
      ? deps.gitFactory(confirmedRoot, timeoutMs, env)
      : boundedSimpleGit(confirmedRoot, timeoutMs, env, undefined, VAULT_GIT_SAFETY_UNSAFE, config);
    return withTimeout(git.raw(args), timeoutMs, `git ${args[0]} (vault packing)`);
  });
}

/**
 * Adapts {@link VaultGitDeps.gitFactory} (if a test injected one) to the narrower 2-arg shape
 * `killableCanonicalRaw` itself expects for ITS OWN `gitFactory` test-seam param — mirrors `git/writer.ts`'s
 * `GitWriter.killableGitFactory()`. Returns `undefined` on the real production path, so `killableCanonicalRaw`
 * spawns a REAL, tree-killable child instead of reusing a test fake that has nothing real to kill.
 *
 * `env` is fixed to the confirmed root's own pinned env ({@link pinnedVaultGitEnv}) rather than threaded
 * from the caller, mirroring how `boundedVaultGitAtConfirmedRoot` always pins it the same way — a test's
 * fake `gitFactory` receives the SAME pinned env a real call would carry via `killableCanonicalRaw`'s own
 * `env` param, so a test asserting on the env sees one consistent value regardless of which path it hits.
 */
function killableVaultGitFactory(
  confirmedRoot: string,
  deps: VaultGitDeps,
): ((repoPath: string, blockTimeoutMs: number) => Pick<SimpleGit, "raw">) | undefined {
  const gf = deps.gitFactory;
  if (!gf) return undefined;
  const pinnedEnv = pinnedVaultGitEnv(confirmedRoot);
  return (repoPath, blockMs) => gf(repoPath, blockMs, pinnedEnv);
}

/**
 * @decision 39ceb732 — these are CANDIDATES ONLY, never exclude one from the watcher directly — see
 *  {@link safeToExcludeNames}, the function that actually decides. `.gitignore` has no effect on an
 *  already-tracked path, so a name straight out of this parser is not provably safe on its own.
 * @decision 687d2a47 — never widen this to full gitignore semantics (negation/glob/nested/root-anchored) —
 *  an unrecognized pattern must be left watched, never guessed at. Never switch the `name/`-form directory
 *  check from `fs.lstatSync` to `fs.statSync` — that reopens the symlink-to-directory over-exclusion this fixed.
 */
export function gitignoredTopLevelNames(repoRoot: string): string[] {
  let raw: string;
  try { raw = fs.readFileSync(path.join(repoRoot, ".gitignore"), "utf8"); }
  catch { return []; }
  const names: string[] = [];
  for (const lineRaw of raw.split(/\r?\n/)) {
    if (lineRaw === "" || /^\s/.test(lineRaw)) continue; // blank, or leading whitespace (significant to git) — leave watched
    if (lineRaw.startsWith("#") || lineRaw.startsWith("!")) continue;
    if (/[*?[\]\\]/.test(lineRaw)) continue; // glob syntax or a backslash escape we don't interpret — leave watched
    if (lineRaw.startsWith("/")) continue; // root-anchored — narrower semantics than we implement; leave watched
    const hasTrailingSlash = /\/$/.test(lineRaw);
    const stripped = lineRaw.replace(/\/$/, ""); // strip only a trailing directory-marker slash
    if (!stripped || stripped.includes("/") || /\s$/.test(stripped)) continue; // nested path or unhandled trailing whitespace — leave watched
    if (hasTrailingSlash) {
      // git's directory-only form — only a real, CURRENT directory qualifies (see doc above). lstatSync,
      // NOT statSync: a symlink-to-dir must NOT count as a directory here (git itself doesn't ignore one).
      let isDir = false;
      try { isDir = fs.lstatSync(path.join(repoRoot, stripped)).isDirectory(); } catch { /* leave watched */ }
      if (!isDir) continue;
    }
    names.push(stripped);
  }
  return names;
}

/**
 * Which of `candidates` (from {@link gitignoredTopLevelNames}) git ALREADY TRACKS — either an exact
 * tracked FILE of that name, or a tracked file somewhere under a same-named directory. ONE batched
 * `git ls-files` call covers every candidate (a single git invocation, not one per name).
 *
 * Do not add a trailing slash to the pathspec (`git ls-files -- foo/` misses a tracked FILE literally
 * named `foo`) and do not newline-split instead of using `-z` (NUL-separated) — `core.quotePath`
 * octal-quotes a non-ASCII tracked path, e.g. a tracked `Café/note.md` prints as `"Caf\303\251/note.md"`
 * (literal backslashes in the output), which a naive newline+`/`-split shreds into garbage. `-z`
 * sidesteps quoting entirely rather than needing a `-c core.quotePath=false` override. Getting either
 * wrong makes a genuinely-tracked path silently report as untracked and offered for exclusion.
 *
 * Fails SAFE: any git error treats every candidate as tracked — i.e. excludes NOTHING — rather than risk
 * dropping history for a name it couldn't verify; a bound timeout (`timeoutMs`, card 509716cc) lands in
 * the same catch, the same way.
 *
 * @decision 687d2a47 — never rely on `git -c core.ignorecase=true` as a substitute for this `:(icase,literal)`
 *  pathspec wrapper — the config knob doesn't reach pathspec matching. Never drop the lowercasing of
 *  returned first-segment names — `:(icase)` finds a case-differing tracked entry but keeps its own on-disk casing.
 */
async function gitTrackedTopLevelNames(
  git: Pick<SimpleGit, "raw">,
  candidates: string[],
  timeoutMs: number = VAULT_GIT_OP_TIMEOUT_MS,
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set();
  try {
    const pathspecs = candidates.map((c) => `:(icase,literal)${c}`);
    const out = await withTimeout(git.raw(["ls-files", "-z", "--", ...pathspecs]), timeoutMs, "git ls-files (vault safeToExcludeNames)");
    const tracked = new Set<string>();
    for (const rel of out.split("\0")) {
      if (!rel) continue;
      tracked.add((rel.split(/[\\/]/)[0] ?? rel).toLowerCase());
    }
    return tracked;
  } catch {
    return new Set(candidates.map((c) => c.toLowerCase()));
  }
}

/**
 * The names actually SAFE to exclude from the watcher for `commitPath`: its gitignored top-level
 * candidates ({@link gitignoredTopLevelNames}) MINUS any git already tracks ({@link gitTrackedTopLevelNames}
 * — a gitignored-but-tracked name must stay watched, since `commitVault`'s `git add .` would still stage
 * an edit to it and the watcher must still be able to see that edit happen). Read/computed ONCE, at
 * `start()` — like `commitPath`/`externallyManaged` elsewhere in this class, this does not react to a
 * LATER `.gitignore` edit or a file being un-tracked without a versioner restart (a daemon restart or vault
 * re-provision); accepted, consistent with the rest of this class's resolve-once-at-start design.
 *
 * `timeoutMs` (card 509716cc) bounds the underlying `git ls-files` call — see
 * {@link gitTrackedTopLevelNames}'s doc for the fail-safe behavior on timeout. Defaults to
 * {@link VAULT_GIT_OP_TIMEOUT_MS}; real callers never override it.
 */
export async function safeToExcludeNames(
  commitPath: string,
  git: Pick<SimpleGit, "raw">,
  timeoutMs: number = VAULT_GIT_OP_TIMEOUT_MS,
): Promise<string[]> {
  const candidates = gitignoredTopLevelNames(commitPath);
  if (candidates.length === 0) return [];
  const tracked = await gitTrackedTopLevelNames(git, candidates, timeoutMs);
  // .toLowerCase() here pairs with gitTrackedTopLevelNames' own lowercasing — see that function's doc
  // (card 687d2a47 finding 3) for why the comparison must be case-insensitive.
  return candidates.filter((n) => !tracked.has(n.toLowerCase()));
}

/**
 * The four hardcoded, LOAD-BEARING exclusions (`.git`/`.obsidian`/`node_modules`/`worktrees` — these are
 * what keep worker worktrees and tool state out of the watcher today; see the module doc above) UNION
 * `extraSafeNames` (see {@link safeToExcludeNames} — the caller's job to have already proven these safe;
 * this function does no safety filtering of its own). Always additive, never a replacement, so the
 * hardcoded four are unconditionally present regardless of `extraSafeNames`.
 *
 * **NOT exported.** This regex is only ever safe to test against a path RELATIVE to `commitPath` — see
 * {@link buildIgnoredMatcher}'s doc for why an ABSOLUTE-path test can match a segment in `commitPath`'s own
 * ancestor chain and kill the whole watcher. Keeping this un-exported means that invariant lives in the
 * one place that constructs a matcher from it, instead of being a convention a second future caller could
 * silently violate by testing the bare pattern against an absolute path (exactly the form Critical-2 named
 * unsafe). `buildIgnoredMatcher` is the only public surface.
 */
function buildIgnoredPattern(commitPath: string, extraSafeNames: string[] = []): RegExp {
  const names = ["\\.git", "\\.obsidian", "node_modules", "worktrees", ...extraSafeNames.map(escapeRegExp)];
  return new RegExp(`(^|[/\\\\])(${names.join("|")})([/\\\\]|$)`);
}

/**
 * The chokidar `ignored` MATCHER (a function, not a bare pattern) for a governing repo root: tests each
 * candidate path RELATIVE TO `commitPath`, never the absolute path. Card 39ceb732's Critical-2 finding:
 * an absolute-path regex can match a segment in `commitPath`'s OWN ANCESTOR chain — including the repo
 * root's own directory name — and chokidar tests the ROOT itself, so a repo at (say)
 * `.../scratch/myvault` with `scratch/` in ITS OWN `.gitignore` got a pattern that matched the root path
 * itself, and chokidar refuses to descend into an ignored root at all: `getWatched()` came back `{}` — a
 * SILENT, TOTAL watcher death, live-verified. Testing the RELATIVE path instead makes this structurally
 * impossible, not just less likely: `path.relative(commitPath, commitPath)` is always `""`, which cannot
 * match `(^|[/\\])(name)([/\\]|$)` for any non-empty name — nothing outside the repo is ever in the string
 * being tested at all. This is the ONLY exported way to get an ignore matcher — {@link buildIgnoredPattern}
 * itself is deliberately un-exported so nothing outside this module can reintroduce the absolute-path form.
 */
export function buildIgnoredMatcher(commitPath: string, extraSafeNames: string[] = []): (p: string) => boolean {
  const pattern = buildIgnoredPattern(commitPath, extraSafeNames);
  return (p: string) => pattern.test(path.relative(commitPath, p));
}

/**
 * Paths we've already warned about for a given repo root — suppresses re-warning on every debounced
 * commit tick while a stuck oversized file just sits there untouched (chokidar re-triggers `commit()` on
 * ANY change under the watched root, which restages every untracked file, including this one, every
 * time). Module-scope + add-only: a daemon restart re-warns once, which is fine; there is no need to
 * evict an entry once the file stops being oversized (it just never gets re-added to this set).
 */
const warnedOversizedFiles = new Set<string>();

/** @decision 54b839c5 — never use `git reset HEAD -- <path>` here; it fails on a repo with no HEAD yet
 *  (a brand-new repo's first commit) — `git reset -- <path>` works there. Never aggregate a per-file reset
 *  failure into one abort; swallow it per-file so one bad unstage doesn't block committing every other file. */
async function unstageOversizedFiles(
  git: Pick<SimpleGit, "raw">,
  root: string,
  files: Array<{ path: string; working_dir: string; index: string }>,
  maxFileBytes: number,
  timeoutMs: number = VAULT_GIT_OP_TIMEOUT_MS,
): Promise<string[]> {
  const skipped: string[] = [];
  for (const f of files) {
    if (f.working_dir === "D" || f.index === "D") continue; // deletion — nothing to stat, nothing to skip
    let size: number;
    try { size = fs.statSync(path.join(root, f.path)).size; } catch { continue; } // gone/unreadable — let the normal flow handle it
    if (size <= maxFileBytes) continue;
    try {
      await withTimeout(git.raw(["reset", "--", f.path]), timeoutMs, `git reset (vault unstage oversized: ${f.path})`);
      skipped.push(f.path);
      const key = `${root}::${f.path}`;
      if (!warnedOversizedFiles.has(key)) {
        warnedOversizedFiles.add(key);
        const rel = f.path.replace(/\\/g, "/");
        console.warn(
          `[vault-versioner] ${rel} is ${humanBytes(size)} (> ${humanBytes(maxFileBytes)}) — skipped from ` +
          `auto-commit. Add "${rel}" to .gitignore to silence this warning.`,
        );
      }
    } catch (err) {
      console.warn(`[vault-versioner] failed to unstage oversized file ${f.path}: ${(err as Error).message}`);
    }
  }
  return skipped;
}

/** @decision 2267e8fa — require BOTH `.status === 128` AND the matched English fatal — `status` alone
 *  also matches an unrelated git fatal that happens to exit 128 for a different reason. */
function isGitIdentityUnresolvedErrorSync(e: unknown): boolean {
  const status = (e as { status?: number | null })?.status;
  if (status !== 128) return false;
  const stderr = (e as { stderr?: Buffer | string })?.stderr;
  const text = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? (e as Error)?.message ?? "");
  return isGitIdentityUnresolvedError({ message: text });
}

/** @decision 2267e8fa — SYNCHRONOUS `resolveGitIdentityFallbackArgs`. Builds a FRESH probe-only opts
 *  object (locale pin added on top of `opts.env`) rather than mutating `opts` — the real commit that
 *  follows must see its own env unchanged. `runGit` mirrors `flushSync`'s `flushExecFileSyncImpl` seam.
 *  @decision 2267e8fa (card 7b59e981) — returns PER-ROLE env overrides via the shared `buildGitIdentityFallbackEnv`
 *  (`git/bounded.ts`), never a shared `-c user.*` pair — see that function's own doc. */
function resolveGitIdentityFallbackArgsSync(
  opts: { cwd: string; stdio: "pipe"; timeout: number; env: NodeJS.ProcessEnv; maxBuffer: number },
  runGit: typeof execFileSync = execFileSync,
): Record<string, string> {
  // @decision 5b50eede (round 4 follow-up, CR 201f0c7e) — was a shell-string execSync("git ...") call,
  // the SAME bare-PATH-lookup hazard every other site here was fixed for; switched to execFileSync +
  // the shared resolver.
  const gitBin = resolveGitBinaryForSpawn();
  const probeOpts = { ...opts, env: localReadGitEnv(opts.env, { LC_ALL: "C", LANGUAGE: "C" }) };
  const identResolvable = (varName: "GIT_AUTHOR_IDENT" | "GIT_COMMITTER_IDENT"): boolean => {
    try {
      runGit(gitBin, ["var", varName], probeOpts);
      return true;
    } catch (e) {
      return !isGitIdentityUnresolvedErrorSync(e);
    }
  };
  return buildGitIdentityFallbackEnv(identResolvable("GIT_AUTHOR_IDENT"), identResolvable("GIT_COMMITTER_IDENT"));
}

/**
 * Card a09b81a0: a legacy project row whose `vaultPath` is a SUBDIR of its own (or another registered
 * project's) code repo resolves, via `resolveVaultRepoContext`'s upward walk, to that code repo's ROOT —
 * so the auto-committer was staging and committing arbitrary code files, on the code repo's own branch,
 * outside `withCanonicalIndexLock` (able to race `mergeBranchLocked`/batch assembly on the shared index).
 * `cb6ba196`/`8d49c36c` only refuse NEW creates/updates into that shape; an untouched legacy row keeps it.
 *
 * One entry per project this daemon knows about — the SAME flattening `index.ts` already does for merge-
 * quarantine re-arm (`project.repoPath` + every `project.repos[].path`), plus `vaultOnly`/`vaultPath` so
 * the exemption below can be decided without a second lookup.
 */
export interface CodeRepoGuardEntry {
  id: string;
  repoPath: string;
  repos: { path: string }[];
  vaultOnly: boolean;
  vaultPath: string;
}

/**
 * Registered ONCE at boot (`index.ts`, from the live `Db`) via {@link setCodeRepoGuardProvider} — a
 * PROVIDER, not a cached snapshot, so a runtime `repoPath` rebind or a freshly created project is visible
 * to the very NEXT `commitVault`/`flushSync` call, with no daemon restart needed. `snapshot()` is called
 * fresh on every check (cheap: a couple of SQLite SELECTs) — never memoized here.
 */
export interface CodeRepoGuard {
  snapshot: () => CodeRepoGuardEntry[];
  /** The human-only `PlatformConfig.sharedVaultRoots`, read LIVE per check (never cached). Absent ⇒ `[]`
   *  ⇒ no repo is ever exempt (fail closed). */
  sharedVaultRoots?: () => string[];
  /** File the durable audit event for a refusal — the caller supplies only the detail payload; this
   *  callback owns the real `db.appendEvent({..., kind:"vault_autocommit_refused_code_repo", ...})` call
   *  (versioner.ts has no `Db` import of its own outside `startVaultVersioners`'s parameter type). */
  recordEvent: (detail: Record<string, unknown>) => void;
}

let codeRepoGuard: CodeRepoGuard | undefined;

/**
 * Wire (or, passing `undefined`, unwire — real callers never do) the code-repo collision guard.
 * **FAIL-OPEN when unset**: a unit test that calls `commitVault`/`flushSync` directly, with no boot-wired
 * `Db`, has nothing to check a collision against and must not refuse just because nothing was wired —
 * see {@link checkCodeRepoCollision}. Production boot ALWAYS wires one (see
 * `vault-commit-code-repo-guard.mjs`'s own boot-wiring assertion) — a forgotten wiring is caught there,
 * never silently masked by this fail-open.
 */
export function setCodeRepoGuardProvider(provider: CodeRepoGuard | undefined): void {
  codeRepoGuard = provider;
}

/** The result of a collision hit — which OTHER registered project/path this `commitPath` collides with.
 *  `unchecked`: the two could not be compared, so nothing is committed, but no collision is claimed. */
export interface CodeRepoCollision {
  collidesWithProjectId: string;
  collidesWithRepoPath: string;
  unchecked?: boolean;
  /** With `unchecked`: what could not be read, when a path can be named. */
  why?: string;
}

const LOOM_HOME_COLLISION_ID = "loom-home";

/** The common git dir of the Loom home's OWN repo (`LOOM_HOME/.git`, never one above it). */
export function loomHomeCommonDir(): CommonDirAnswer {
  const dot = locateDotGit(LOOM_HOME);
  if (dot.kind === "unchecked") return otherCommonDir(dot);
  return dot.kind === "found" ? { kind: "found", commonDir: dot.commonDir } : { kind: "none" };
}

/**
 * A registered repo's common dir. The everyday shape costs no real-path call; anything else takes the walk that
 * tells "no repo" from "could not be read". `toplevel` is its lock key.
 */
function candidateCommonDir(candidate: string, toplevel: string): CommonDirAnswer {
  const text = path.resolve(candidate);
  if ((process.platform === "win32" ? text.toLowerCase() : text) === toplevel) {
    const plain = plainCommonDir(toplevel);
    if (plain !== null) return { kind: "found", commonDir: plain };
  }
  return commonDirOf(candidate);
}

/**
 * Does this work tree's git data lie anywhere but its own plain `.git` folder (a pointer, a link, a `commondir`,
 * a linked worktree, a separate git dir)? Only then can it be somebody else's repo.
 */
function gitDataElsewhere(commitPath: string): boolean {
  const root = resolveGitToplevelSync(commitPath);
  return plainCommonDir(root) === null && locateDotGit(root).kind !== "absent";
}

/**
 * Whether `candidateKey` (an already-canonicalized {@link canonicalRepoLockKey} result) names the SAME
 * directory as, or a path-segment-aware DESCENDANT of, `rootKey` (also already-canonicalized). Plain
 * `startsWith` would wrongly match a sibling whose name happens to extend the root's (`mono2` vs `mono`);
 * this requires a full path-segment boundary between them.
 *
 * @decision a09b81a0 — pure path comparison, deliberately never a per-candidate git-toplevel probe; see
 *  the decision record's round-2 section for why.
 */
function isCanonicallyAtOrUnder(candidateKey: string, rootKey: string): boolean {
  if (candidateKey === rootKey) return true;
  const rootWithSep = rootKey.endsWith(path.sep) ? rootKey : rootKey + path.sep;
  return candidateKey.startsWith(rootWithSep);
}

/**
 * Canonicalize by git COMMON-DIR identity (any worktree of the SAME physical repo resolves to the SAME
 * key), as opposed to `canonicalRepoLockKey`'s TOPLEVEL-only keying (a linked worktree's own `.git` FILE
 * keys differently from its main checkout's `.git` directory).
 *
 * @decision cc684616 — this key is strictly ADDITIVE: never replace `canonicalRepoLockKey`'s keying with
 * it, and never drop the existing toplevel check in {@link collidesByToplevelOrCommonDir} below.
 *
 * The common dir is the one {@link locateDotGit} reads, the same as the committer's judgement, so a bare
 * or separate git dir compares by the folder that is really written. `null` means "no judged git data",
 * never a wildcard match.
 *
 * @decision e96aebf2 — never fall back to a toplevel here: a bare or separate common dir would compare unequal.
 */
function canonicalCommonDirKey(repoPath: string): string | null {
  return commonDirKeyAt(resolveGitToplevelSync(repoPath));
}

/** {@link canonicalCommonDirKey} for a caller that already holds the toplevel. */
function commonDirKeyAt(toplevel: string): string | null {
  // Disk only: the common dir needs no git child, and this runs on the shutdown flush too.
  let commonDir = plainCommonDir(toplevel);
  if (commonDir === null) {
    const dot = locateDotGit(toplevel);
    if (dot.kind !== "found") return null;
    commonDir = dot.commonDir;
  }
  return process.platform === "win32" ? commonDir.toLowerCase() : commonDir;
}

/**
 * Whether a registered repo collides with the commitPath under EITHER the toplevel at-or-under rule (by
 * path, {@link isCanonicallyAtOrUnder}, or by file identity) OR the two share the SAME git common-dir
 * identity ({@link canonicalCommonDirKey} — any worktree of the SAME physical repo).
 *
 * `candidateKey`/`keyToplevel` are the ALREADY-canonicalized `canonicalRepoLockKey` results the caller has
 * on hand (avoids recomputing them). `keyCommon` is the commitPath's OWN common-dir key, ALSO precomputed
 * once by the caller (never per-candidate — see the hoist note on `checkCodeRepoCollision`) — only the
 * CANDIDATE's own common-dir key is computed fresh here, and only after the toplevel check misses.
 * `reach` other than `ok`: nothing more about the candidate is asked, only its path text is compared.
 *
 * @decision e96aebf2 — a candidate that is absent or not reachable at all (a missing drive) counts as different.
 * One that is there but cannot be read is `unknown`, which blocks only a vault whose git data lies `elsewhere`
 * than its own plain `.git` folder: one damaged project never stops an ordinary vault.
 */
function collidesByToplevelOrCommonDir(
  candidate: string,
  candidateKey: string,
  reach: "ok" | "gone" | "unreadable",
  keyToplevel: string,
  keyCommon: string | null,
  elsewhere: () => boolean,
  look: DiskView,
): { is: Sameness; why?: string } {
  if (isCanonicallyAtOrUnder(candidateKey, keyToplevel)) return { is: "same" };
  if (!look.known(keyToplevel) || (keyCommon !== null && !look.known(keyCommon))) return { is: "unknown" };
  const unread = (why: string): { is: Sameness; why?: string } => (elsewhere() ? { is: "unknown", why } : { is: "different" });
  if (reach === "gone") return { is: "different" };
  if (reach === "unreadable") return unread(`${quoteInertPath(candidate)} cannot be read`);
  if (look.atOrUnder(candidateKey, keyToplevel)) return { is: "same" };
  if (keyCommon === null) return { is: "different" }; // commitPath has no common dir to share
  const theirs = candidateCommonDir(candidate, candidateKey);
  if (theirs.kind === "unknown") return unread(theirs.why);
  if (theirs.kind === "none" || (theirs.stale && !elsewhere())) return { is: "different" };
  const common = process.platform === "win32" ? theirs.commonDir.toLowerCase() : theirs.commonDir;
  return { is: common === keyCommon || look.sameFile(common, keyCommon) === "same" ? "same" : "different" };
}

/** A registered path's lock key; only its text when the path did not answer. */
function candidateLockKey(candidate: string, dead: boolean): string {
  if (!dead) return canonicalRepoLockKey(candidate);
  const text = path.resolve(candidate);
  return process.platform === "win32" ? text.toLowerCase() : text;
}

/**
 * @decision 7c1d6dbf — exempt ONLY when the governing root EQUALS an entry of the human-only
 * `sharedVaultRoots` list ({@link isSharedVaultRoot}); never layout inference (that was gameable).
 *
 * A repo that is some project's registered `repoPath` is exempt too if listed. Empty or unwired list ⇒ no exemption (fail closed). The list is read LIVE via the provider on every
 * check, never cached, so a Settings edit applies to the very next commit.
 */
export function isRecognizedVaultRoot(commitPath: string): boolean {
  // Only a commitPath that IS its own walked git toplevel can match: on a rev-parse failure the fallback
  // commitPath is the vault SUBFOLDER, and a listed subfolder must never exempt the repo `git add -A` stages.
  if (canonicalSharedRootKey(commitPath) !== canonicalSharedRootKey(resolveGitToplevelSync(commitPath))) return false;
  return isSharedVaultRoot(commitPath, codeRepoGuard?.sharedVaultRoots?.());
}

/**
 * Whether `commitPath` (an ALREADY-RESOLVED governing repo root — the point every real caller below checks
 * this at) canonically collides with some registered project's own code repo (`repoPath` or a `repos[]`
 * entry) — i.e. staging/committing here would commit THAT project's code, not vault content. Matches a
 * candidate that is canonically AT-OR-UNDER `commitPath`, not just an exact match — see
 * {@link isCanonicallyAtOrUnder}.
 *
 * EXEMPTS a recognized vault root (round 3) UNCONDITIONALLY, before the per-candidate loop below ever
 * runs — see {@link isRecognizedVaultRoot}.
 *
 * ALSO EXEMPTS a TRUE vault-only project, decided PER CANDIDATE: only when the matched candidate IS that
 * entry's own `repoPath`, re-verified against `entry.vaultPath` rather than trusting the flag alone. This
 * is a SEPARATE, narrower exemption from the vault-root one above (exact `repoPath === vaultPath` pairing,
 * e.g. the `5af9020b` legacy-aliased-code shape) and stays in place unchanged.
 *
 * @decision a09b81a0 — see the decision record's round-2 section for the monorepo-subdir repro the
 *  at-or-under rule closes and why the vaultOnly exemption moved from per-entry to per-candidate, and its
 *  round-3 section for the vault-root exemption and the anti-gaming argument behind it.
 *
 * FAIL-OPEN (returns `null`) when no provider is registered — see {@link setCodeRepoGuardProvider}.
 */
function checkCodeRepoCollision(commitPath: string, dead: Set<string> = new Set()): CodeRepoCollision | null {
  const look = new DiskView(dead);
  // @decision e96aebf2 — the Loom home's own repo counts like a registered one, though no project lists it:
  // before every exemption, and with or without a wired guard.
  const mine = canonicalCommonDirKey(commitPath);
  let elsewhereAnswer: boolean | undefined;
  const elsewhere = (): boolean => (elsewhereAnswer ??= gitDataElsewhere(commitPath));
  const homeHit = { collidesWithProjectId: LOOM_HOME_COLLISION_ID, collidesWithRepoPath: LOOM_HOME };
  // The vault's own git data lies elsewhere and cannot be read: there is nothing to compare anybody with.
  if (mine === null && elsewhere()) return { ...homeHit, unchecked: true, why: `the git data of ${quoteInertPath(commitPath)} cannot be read` };
  const homeCommon = loomHomeCommonDir();
  if (mine !== null && homeCommon.kind === "found") {
    const home = look.compare(mine, homeCommon.commonDir);
    // A stale pointer's answer stops only git data lying elsewhere ({@link otherCommonDir}).
    if (home === "same" && (!homeCommon.stale || elsewhere())) return homeHit;
    if (home === "unknown" && (elsewhere() || !look.known(mine))) return { ...homeHit, unchecked: true, why: `${quoteInertPath(homeCommon.commonDir)} cannot be compared with it` };
  } else if (homeCommon.kind === "unknown" && elsewhere()) {
    return { ...homeHit, unchecked: true, why: homeCommon.why };
  }
  if (!codeRepoGuard) return null;
  const key = canonicalRepoLockKey(commitPath);
  // @decision cc684616 — HOISTED: commitPath's own common-dir key is INVARIANT across this call; compute
  // it ONCE, never per-candidate — see the decision record for the UNC/SMB-share cost this avoids.
  const keyCommon = mine;
  const entries = codeRepoGuard.snapshot();
  if (isRecognizedVaultRoot(commitPath)) return null;
  let unchecked: CodeRepoCollision | null = null;
  for (const entry of entries) {
    const candidates = [entry.repoPath, ...entry.repos.map((r) => r.path)];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const reach = look.reach(candidate);
      const candidateKey = candidateLockKey(candidate, reach !== "ok");
      // @decision cc684616 — ALSO collides when `candidate` is a different WORKTREE of the SAME
      // physical repo `commitPath` resolves to, not just toplevel-at-or-under.
      const { is: collides, why } = collidesByToplevelOrCommonDir(candidate, candidateKey, reach, key, keyCommon, elsewhere, look);
      if (collides === "different") continue;
      const isOwnRepoPath = candidate === entry.repoPath;
      if (isOwnRepoPath && entry.vaultOnly && canonicalRepoLockKey(entry.repoPath) === canonicalRepoLockKey(entry.vaultPath)) continue;
      const hit = { collidesWithProjectId: entry.id, collidesWithRepoPath: candidate };
      if (collides === "same") return hit;
      unchecked ??= { ...hit, unchecked: true, ...(why ? { why } : {}) };
    }
  }
  return unchecked;
}

/**
 * @decision a09b81a0 — round 3: when `commitPath` is merge-eligible (below), the auto-committer's own
 * add+commit sequence must take `withCanonicalIndexLock` for it, keyed EXACTLY like a real merge would —
 * see {@link commitVault}'s own call site for the lock.
 *
 * Whether `commitPath` (an already-RESOLVED governing root) canonically EQUALS some registered project's
 * own `repoPath` or a `repos[]` entry — i.e. a real `mergeBranchLocked`/batch merge or a `GitWriter`
 * commit/checkout/createBranch for THAT project could also target this exact physical repo. EXACT match
 * only, deliberately never at-or-under: every real canonical-index lock is keyed via `canonicalRepoLockKey`
 * (`git/repo-lock.ts`) on that same `repoPath` value (see `git/worktrees.ts`'s `mergeBranch`, `git/writer.ts`'s
 * `GitWriter`), never a derived ancestor.
 *
 * @decision 7673d096 — `canonicalRepoLockKey` now keys on the resolved git TOPLEVEL, which closes what used
 * to be a known subdir-bound-project gap in this exact-match check. See that decision record's own
 * "Consequence for a09b81a0's isCommitPathMergeEligible" section for the full explanation.
 *
 * Independent of {@link checkCodeRepoCollision}'s own collision/exemption verdict — a repo can be BOTH a
 * recognized vault root (exempt from refusal) AND merge-eligible (needs the lock) at once, which is
 * exactly the shared-vault shape this whole round exists for.
 *
 * FAIL-OPEN (returns `false`, no lock) when no provider is registered, mirroring
 * {@link checkCodeRepoCollision}'s own fail-open.
 */
function isCommitPathMergeEligible(commitPath: string, dead: Set<string> = new Set()): boolean {
  if (!codeRepoGuard) return false;
  const key = canonicalRepoLockKey(commitPath);
  const look = new DiskView(dead);
  for (const entry of codeRepoGuard.snapshot()) {
    const candidates = [entry.repoPath, ...entry.repos.map((r) => r.path)];
    for (const candidate of candidates) {
      if (candidate && candidateLockKey(candidate, look.isDead(candidate)) === key) return true;
    }
  }
  return false;
}

/** One warn + one durable event per (subjectPath, commitPath) per PROCESS — never one per debounce tick
 *  (the tick, and the UI-write path via `commitVault`, can both re-hit the SAME collision repeatedly for
 *  as long as it remains unfixed). `subjectPath` is whatever identity the caller has for "which vault" —
 *  the project's raw configured `vaultPath` at `startVaultVersioners`, or `commitVault`/`flushSync`'s own
 *  (already-resolved) `commitPath` when no distinct raw path is available to them. */
const warnedCodeRepoCollisions = new Set<string>();

function refuseCodeRepoCollision(
  subjectPath: string,
  commitPath: string,
  collision: CodeRepoCollision,
  source: "boot" | "commit_vault" | "flush_sync",
  projectId?: string,
): void {
  if (collision.unchecked) {
    // Reported like any other "could not be checked": once it lasts, and cleared by a good answer.
    const elsewhere = collision.why ? `: ${collision.why}, and this vault's git data lies elsewhere than a .git folder of its own` : "";
    noteVaultGitRefusal(subjectPath, uncheckedVaultGit(commitPath, `it cannot be told apart from the repo ${collision.collidesWithRepoPath}${elsewhere}`),source === "boot" ? "boot" : source, projectId);
    return;
  }
  const dedupeKey = `${subjectPath.replace(/\\/g, "/")}::${canonicalRepoLockKey(commitPath)}`;
  if (warnedCodeRepoCollisions.has(dedupeKey)) return;
  warnedCodeRepoCollisions.add(dedupeKey);
  const whose = collision.collidesWithProjectId === LOOM_HOME_COLLISION_ID
    ? "Loom's own home repository"
    : `registered project ${collision.collidesWithProjectId}'s own code repo`;
  console.warn(
    `[vault-versioner] ${subjectPath} resolves to ${commitPath}, which IS ${whose} (${collision.collidesWithRepoPath}) — refusing to ` +
    `auto-commit arbitrary code files into it (card a09b81a0).`,
  );
  try {
    codeRepoGuard?.recordEvent({
      ...(projectId ? { projectId } : {}),
      vaultPath: subjectPath,
      commitPath,
      collidesWithProjectId: collision.collidesWithProjectId,
      collidesWithRepoPath: collision.collidesWithRepoPath,
      source,
    });
  } catch { /* best-effort — an audit-event fault must never block the refusal itself */ }
}

/**
 * @decision f098fbd9 — refuse (never pathspec-scope) a commit whose toplevel is an ancestor of the vault
 * unless {@link isRecognizedVaultRoot}; never add a second signal.
 *
 * The vault dir itself is always fine; an unwired provider fails open like {@link checkCodeRepoCollision}.
 */
function isUnrecognizedAncestorRoot(vaultPath: string, commitPath: string): boolean {
  if (!codeRepoGuard) return false;
  if (canonicalSharedRootKey(vaultPath) === canonicalSharedRootKey(commitPath)) return false;
  return !isRecognizedVaultRoot(commitPath);
}

/** One warn + one durable event per (vaultPath, commitPath) per process, like {@link refuseCodeRepoCollision}. */
const warnedAncestorRootRefusals = new Set<string>();

/** @decision daa5d02f — a filed `-cleared` must drop that vault's refusal dedupe keys, or a re-refusal is silent. */
function forgetAncestorRootRefusals(vaultPath: string): void {
  const prefix = `${canonicalSharedRootKey(vaultPath)}::`;
  for (const k of [...warnedAncestorRootRefusals]) if (k.startsWith(prefix)) warnedAncestorRootRefusals.delete(k);
}

function refuseUnrecognizedAncestorRoot(
  vaultPath: string,
  commitPath: string,
  source: "boot" | "auto_commit" | "flush_sync",
  projectId?: string,
): void {
  const dedupeKey = `${canonicalSharedRootKey(vaultPath)}::${canonicalSharedRootKey(commitPath)}::${source}`;
  if (warnedAncestorRootRefusals.has(dedupeKey)) return;
  warnedAncestorRootRefusals.add(dedupeKey);
  console.warn(
    `[vault-versioner] ${vaultPath} is governed by ${commitPath}, an ancestor git repo that is neither the vault ` +
    `itself nor listed under Settings → Platform → sharedVaultRoots — refusing to auto-commit (it would stage ` +
    `that whole repo). If it really is a shared notes vault, add ${commitPath} to sharedVaultRoots (Settings → Platform) ` +
    `(a vault refused at boot starts as soon as the list is saved; no restart needed).`,
  );
  try {
    codeRepoGuard?.recordEvent({
      ...(projectId ? { projectId } : {}),
      reason: "unrecognized-ancestor-root",
      vaultPath,
      commitPath,
      source,
    });
  } catch { /* best-effort — an audit-event fault must never block the refusal itself */ }
}

/** Why the vault committer will not act on git's answer for a folder. `unchecked` is git or the disk failing
 *  to answer: it becomes a durable event only when it lasts. The other two are one at once. */
export interface VaultGitRefusal {
  kind: "redirected" | "foreign-git-dir" | "unchecked" | "repo-config";
  message: string;
  /** What is wrong, independent of which folder under the `.git` was asked about: one episode per cause. */
  cause: string;
}

function uncheckedVaultGit(dir: string, why: unknown): VaultGitRefusal {
  // @decision 9a7fe016 — the whole text is masked before its first line is taken.
  const text = inertText(maskedLine(String((why as Error)?.message ?? why)));
  // Without the call label: the same failure seen by a tick and by a write is one cause.
  const cause = `unchecked ${text.replace(/ ?\(vault [^)]*\)/g, "")}`;
  return { kind: "unchecked", cause, message: `the repository of ${quoteInertPath(dir)} could not be checked (${text})` };
}

function foreignVaultGit(why: string): VaultGitRefusal {
  return { kind: "foreign-git-dir", cause: `foreign ${why}`, message: `${why}. Loom does not commit there.` };
}

/** A linked worktree at `root` whose HEAD is lost; `remedy` is {@link lostWorktreeHead}'s text. */
function lostHeadRefusal(root: string, remedy: string): VaultGitRefusal {
  return { kind: "redirected", cause: `damaged ${root}`, message: `git cannot use the .git in ${quoteInertPath(root)}. ${remedy}` };
}

/** Is `<root>/.git` a repo folder whose HEAD git cannot use? An empty `.git` folder is not: nothing to lose. */
function damagedHead(root: string): boolean {
  const gitDir = path.join(root, ".git");
  const read = readGitPointerFileSync(path.join(gitDir, "HEAD"));
  if (read.ok) return !/^(ref:\s*refs\/|[0-9a-f]{40})/.test(read.text);
  return read.reason === "absent" && fs.existsSync(path.join(gitDir, "objects"));
}

/** git's answers about one vault folder, asked without blocking or, at shutdown, synchronously. */
interface VaultProbe {
  isRepo: GitAsk<boolean>;
  root: GitAsk<string>;
  common: GitAsk<string>;
}

/** The asynchronous answers come from `gitDeps`' bounded instance; the synchronous ones are the same
 *  three questions through `execFileSync`, each with a short limit. */
function vaultProbe(dir: string, deps: VaultGitDeps): VaultProbe {
  const bounded = boundedVaultGit(dir, deps, messageClassifiedProbeEnv());
  const now = (...args: string[]): string => {
    return (deps.flushExecFileSyncImpl ?? execFileSync)(
      resolveGitBinaryForSpawn(), [...VAULT_GIT_SAFETY_ARGS, "rev-parse", ...args], { cwd: dir, env: messageClassifiedProbeEnv(), stdio: "pipe", timeout: ASK_NOW_TIMEOUT_MS },
    ).toString().replace(/[\r\n]+$/, "");
  };
  const { git, timeoutMs } = bounded;
  return {
    isRepo: {
      now: () => now("--is-inside-work-tree") === "true",
      later: () => withTimeout(git.checkIsRepo(), timeoutMs, "git check-is-repo (vault probe)"),
    },
    root: {
      now: () => now("--show-toplevel"),
      later: () => withTimeout(git.revparse(["--show-toplevel"]), timeoutMs, "git rev-parse --show-toplevel (vault probe)"),
    },
    common: {
      now: () => now("--path-format=absolute", "--git-common-dir"),
      later: () => withTimeout(git.revparse(["--path-format=absolute", "--git-common-dir"]), timeoutMs, "git rev-parse --git-common-dir (vault probe)"),
    },
  };
}

/** `judged`: no refusal, and `hookOff` holds the settings every following git call must carry. `promisor`:
 *  a partial clone, whose missing objects are not fetched here. */
type RepoConfigVerdict = { refusal: VaultGitRefusal } | { refusal: null; hookOff: string[]; promisor: boolean };

/** git's words when it needs an object a partial clone does not hold and may not fetch it. */
function isMissingObjectError(err: unknown): boolean {
  const text = `${(err as Error)?.message ?? err} ${(err as { stderr?: unknown })?.stderr ?? ""}`;
  return /lazy fetching disabled|bad (tree |blob )?object|unable to read|could not fetch|missing (blob|tree)|transport '[^']*' not allowed/i.test(text);
}

function missingObjectRefusal(root: string): VaultGitRefusal {
  return {
    kind: "repo-config",
    cause: `partial clone lacks an object ${root}`,
    message: `${quoteInertPath(root)} is a partial clone and git needs an object it does not hold. Loom does not download for a vault: fetch the missing data once, and committing resumes.`,
  };
}

/**
 * May git run a clean on this repository's files? Asked of every root Loom is about to commit, before the
 * first git call that reads file content (`status`, `add`). A listing that cannot be read refuses.
 *
 * @decision 81ed9147 — never skip this for a shutdown or an "only unchecked before" vault: unlike the
 *  discovery judgement, nothing downstream stops a planted program.
 */
function* repoConfigSteps(root: string, deps: VaultGitDeps): Judging<RepoConfigVerdict> {
  // No `.git`: nothing of the repository's own to read (a `git init` that follows writes none of these keys).
  if (!fs.existsSync(path.join(root, ".git"))) return { refusal: null, hookOff: [], promisor: false };
  // `git config` alone honours GIT_CONFIG: left in, it would list another file than the one `add` reads.
  const env = pinnedVaultGitEnv(root);
  deleteEnvKeys(env, ["GIT_CONFIG"]);
  const timeoutMs = deps.timeoutMs ?? VAULT_GIT_OP_TIMEOUT_MS;
  const run = (args: string[]): string => (deps.flushExecFileSyncImpl ?? execFileSync)(
    resolveGitBinaryForSpawn(), [...VAULT_GIT_SAFETY_ARGS, ...args], { cwd: root, env, stdio: "pipe", timeout: ASK_NOW_TIMEOUT_MS },
  ).toString();
  const ask = (args: string[], label: string): GitAsk<string> => ({
    now: () => run(args),
    later: () => {
      const git = deps.gitFactory
        ? deps.gitFactory(root, timeoutMs, env)
        : boundedSimpleGit(root, timeoutMs, env, undefined, VAULT_GIT_SAFETY_UNSAFE, VAULT_GIT_SAFETY_CONFIG);
      return withTimeout(git.raw(args), timeoutMs, label);
    },
  });
  try {
    const entries = parseConfigListing(yield ask(REPO_CONFIG_LIST_ARGS, "git config --list (vault repo config)"));
    let commonDir = "";
    if (entries.some((e) => e.key === "lfs.storage")) {
      commonDir = ((yield ask(["rev-parse", "--path-format=absolute", "--git-common-dir"], "git rev-parse --git-common-dir (vault repo config)")) as string).replace(/[\r\n]+$/, "");
      if (!commonDir) return { refusal: uncheckedVaultGit(root, "git named no git folder") };
    }
    const { refused, hookOff, promisor } = judgeRepoConfig(entries, root, () => commonDir);
    if (refused.length > 0) return { refusal: { kind: "repo-config", ...repoConfigRefusalText(root, refused) } };
    // @decision 81ed9147 — a nested repository whose name did not decode looks absent and `add` would enter it.
    if (gitlinks(yield ask(NESTED_LIST_ARGS, "git ls-files (vault nested repositories)")).undecodable) {
      return { refusal: { kind: "repo-config", cause: `undecodable nested repository ${root}`, message: `Loom cannot read the name of a nested repository in ${quoteInertPath(root)} (it is not valid UTF-8), so it does not commit there. Rename that folder.` } };
    }
    return { refusal: null, hookOff, promisor };
  } catch (e) {
    // A git that cannot list scopes never will: say so at once, not after a streak of "could not check".
    if (/unknown option\W+show-scope/.test(`${(e as Error)?.message ?? e} ${(e as { stderr?: unknown })?.stderr ?? ""}`)) {
      return { refusal: { kind: "repo-config", cause: "git too old", message: `git is too old for Loom to check the config of ${quoteInertPath(root)} (it needs git 2.26 or later), so nothing is committed there. Update git.` } };
    }
    return { refusal: uncheckedVaultGit(root, e) };
  }
}

/**
 * Judge git's discovery answers for `dir` against the disk. `null`: go on as before. `gitRoot` is `null`
 * when git said "inside a work tree" but then named none.
 *
 * @decision e96aebf2 — "git says no" passes only with no `.git` on the way up, or one at `dir` itself
 * (the commit then lands in `dir`, whatever core.bare/core.worktree claim). Behind a pointer, git's own
 * common dir must be the one read off the disk.
 */
function* discoverySteps(dir: string, isRepo: boolean, gitRoot: string | null, commonAsk: GitAsk<string>): Judging<VaultGitRefusal | null> {
  const walk = findDotGitRoot(dir);
  if (walk.kind === "unchecked") return uncheckedVaultGit(dir, walk.why);
  const found = walk.kind === "found" ? walk.root : null;
  // git skips such a folder: it would answer from the repo above, or `git init` would write over it. Asked
  // before the judgement below, which can only say "could not be checked" about a HEAD: this one has a remedy.
  if (found !== null && damagedHead(found)) {
    return { kind: "redirected", cause: `damaged ${found}`, message: `git cannot use the .git in ${quoteInertPath(found)}. ${redirectRemedy(found)}` };
  }
  const lostHead = found === null ? null : lostWorktreeHead(found);
  if (lostHead !== null) return lostHeadRefusal(found!, lostHead);
  const dot = found === null ? null : yield* dotGitSteps(found);
  if (dot?.kind === "unchecked") return uncheckedVaultGit(dir, dot.why);
  if (dot?.kind === "foreign") return foreignVaultGit(dot.why);
  if (isRepo) {
    if (!gitRoot) return uncheckedVaultGit(dir, "git named no work tree");
    const top = found === null ? "different" : compareOnDisk(found, gitRoot);
    if (top === "unknown") return uncheckedVaultGit(dir, `whether git's work tree ${gitRoot} is this folder's cannot be read`);
    if (top === "different") {
      return { kind: "redirected", cause: `redirected ${found} ${gitRoot}`, message: untrustedToplevelText(dir, { kind: "redirected", toplevel: gitRoot, found }) };
    }
    if (dot?.kind !== "ok" || !dot.indirect) return null;
    let common: string;
    try {
      const out: string = yield commonAsk;
      common = out.replace(/[\r\n]+$/, "").split(/\r?\n/).pop()!;
    } catch (e) {
      return uncheckedVaultGit(dir, e);
    }
    if (samePathOnDisk(common, dot.commonDir)) return null;
    return uncheckedVaultGit(dir, `git takes its data from ${common}, the disk says ${dot.commonDir}`);
  }
  if (found === null) return null;
  if (samePathOnDisk(found, dir)) {
    // "git says no" about the folder's own .git passes for a plain folder; behind a pointer or a link only
    // when core.bare alone says it (ownership is asked by every caller, like for any other commit root).
    if (dot?.kind !== "ok" || !dot.indirect) return null;
    try {
      if (yield* deniedOnlyByBareSteps(dot.gitDir)) return null;
    } catch (e) {
      return uncheckedVaultGit(dir, e);
    }
    return { kind: "redirected", cause: `denied-pointer ${found} ${dot.gitDir}`, message: `${quoteInertPath(path.join(found, ".git"))} leads to ${quoteInertPath(dot.gitDir)}, which git does not accept as this folder's own repository. Loom does not commit there.` };
  }
  return {
    kind: "redirected",
    cause: `denied ${found}`,
    message: `git says ${quoteInertPath(dir)} is in no repository, but the nearest .git is in ${quoteInertPath(found)}. ${redirectRemedy(found)}`,
  };
}

/** git's discovery threw: what the disk says about the `.git` is the better reason, when it says anything. */
function* diskRefusalSteps(dir: string): Judging<VaultGitRefusal | null> {
  const walk = findDotGitRoot(dir);
  if (walk.kind === "unchecked") return uncheckedVaultGit(dir, walk.why);
  // git 2.55 or later throws for a lost linked-worktree HEAD in words no classifier takes: ask the disk, as below.
  const lostHead = walk.kind === "found" ? lostWorktreeHead(walk.root) : null;
  if (walk.kind === "found" && lostHead !== null) return lostHeadRefusal(walk.root, lostHead);
  const dot = walk.kind === "found" ? yield* dotGitSteps(walk.root) : null;
  if (dot?.kind === "unchecked") return uncheckedVaultGit(dir, dot.why);
  return dot?.kind === "foreign" ? foreignVaultGit(dot.why) : null;
}

/** An open `untrusted-git-answer` episode: the vaultPath spelling it was filed under (the clear must repeat
 *  it, the attention list keys on it), the key of the folder whose `.git` governed it, and the shown text. */
interface GitEpisode { filedAs: string; rootKey: string; cause?: string }
/** Keyed per vault (`canonicalSharedRootKey`), so every spelling of it shares one episode. Seeded from the
 *  durable events at boot, so a restart does not start a second episode. */
const openGitRefusals = new Map<string, GitEpisode>();
/** `unchecked` answers in a row per vault, and when the first one arrived. */
const uncheckedStreaks = new Map<string, { count: number; since: number }>();
/** An `unchecked` answer is reported once it has repeated this often, or lasted this long. */
const UNCHECKED_REPORT_COUNT = 5;
const UNCHECKED_REPORT_MS = 10 * 60_000;
/** A versioner that could not check retries after this many debounce periods (2 min at the default 5 s), so
 *  it is reported and resumes with no file change. */
const UNCHECKED_RETRY_DEBOUNCES = 24;

/** The key of the folder whose `.git` governs `dir` (`dir` itself when none does). */
function governingKey(dir: string): string {
  const walk = findDotGitRoot(dir);
  return canonicalSharedRootKey(walk.kind === "found" ? walk.root : walk.kind === "unchecked" ? walk.at : dir);
}

/** File (or, on `null`, clear) the owner-visible refusal for `vaultPath`. Never throws.
 *
 * @decision e96aebf2 — one episode per vault; a good answer clears its spellings AND every episode under the
 * same governing root. A lasting `unchecked` must become visible, a single one must not. */
function noteVaultGitRefusal(
  vaultPath: string,
  refusal: VaultGitRefusal | null,
  source: "boot" | "auto_commit" | "commit_vault" | "flush_sync",
  projectId?: string,
): void {
  const key = canonicalSharedRootKey(vaultPath);
  const detail = { ...(projectId ? { projectId } : {}), vaultPath, source };
  try {
    if (refusal === null) {
      if (openGitRefusals.size === 0 && uncheckedStreaks.size === 0) return;
      const root = governingKey(vaultPath);
      uncheckedStreaks.delete(key);
      uncheckedStreaks.delete(root);
      for (const [k, episode] of openGitRefusals) {
        if (k !== key && k !== root && episode.rootKey !== root && episode.rootKey !== key) continue;
        openGitRefusals.delete(k);
        uncheckedStreaks.delete(k);
        codeRepoGuard?.recordEvent({ ...detail, vaultPath: episode.filedAs, reason: "untrusted-git-answer-cleared" });
      }
      return;
    }
    if (refusal.kind === "unchecked") {
      const streak = uncheckedStreaks.get(key) ?? { count: 0, since: Date.now() };
      streak.count++;
      uncheckedStreaks.set(key, streak);
      if (streak.count === 1) console.warn(`[vault-versioner] ${vaultPath} not committing: ${refusal.message}`);
      if (streak.count < UNCHECKED_REPORT_COUNT && Date.now() - streak.since < UNCHECKED_REPORT_MS) return;
    } else {
      uncheckedStreaks.delete(key);
    }
    const open = openGitRefusals.get(key);
    if (open && (open.cause === undefined || open.cause === refusal.cause)) { open.cause = refusal.cause; return; }
    // A changed reason is a new event under the SAME spelling: the attention list shows the newest one.
    const episode = { filedAs: open?.filedAs ?? vaultPath, rootKey: governingKey(vaultPath), cause: refusal.cause };
    openGitRefusals.set(key, episode);
    console.warn(`[vault-versioner] ${vaultPath} not committing: ${refusal.message}`);
    codeRepoGuard?.recordEvent({ ...detail, vaultPath: episode.filedAs, reason: "untrusted-git-answer", message: refusal.message, rootKey: episode.rootKey, cause: episode.cause });
  } catch { /* best-effort — an audit-event fault must never block the refusal itself */ }
}

/** `commitVault`'s own result (replaces a bare `boolean` — card a09b81a0): `blockedReason` is present
 *  (and `committed:false`) ONLY for the code-repo-collision, pause-lease and untrusted-git refusals,
 *  distinct from every OTHER silent backoff this function already had (quarantined / externally-managed /
 *  nothing-staged / operational-dir / oversized-only) — those stay `committed:false` with no reason. Exists
 *  so `vault/writer.ts`'s UI-write callers can surface THIS specific refusal to their own caller instead of
 *  swallowing it indistinguishably from an ordinary no-op backoff. */
export interface CommitVaultResult {
  committed: boolean;
  blockedReason?: "code-repo-collision" | "paused" | "untrusted-git";
}

/**
 * Stage-all + commit a vault folder, honoring the same externally-managed backoff as the
 * auto-committer: if the vault sits inside a git repo whose root is ABOVE the vault folder
 * (e.g. a vault-wide Obsidian Git repo), we do NOT init or commit, to avoid double-committing.
 * Initializes a repo at the vault folder itself if there is none. Returns true if a commit was
 * made, false if skipped (externally managed, or nothing staged to commit).
 *
 * This is THE single vault commit path — shared by the auto-committer (below) and human UI
 * writes (vault/writer.ts) so the history stays consistent and there is no second git mechanism.
 *
 * **Identity fallback:** unlike `git/writer.ts` (which commits with NO identity override, by
 * deliberate convention — the Loom repo itself always has one configured), this path runs
 * unattended on an arbitrary end-user's machine, which may have no resolvable git identity at
 * all. When git can resolve the repo's identity (by its OWN full precedence — role-scoped env,
 * `user.name`/`user.email` config, `EMAIL`, or auto-detect; probed via `resolveGitIdentityFallbackArgs`,
 * card `2267e8fa`), we commit exactly as before — their identity, un-overridden. Only when git itself
 * cannot determine an identity for the author OR the committer do we fall back to a generic, non-personal
 * `Loom <loom@localhost>` identity for that one unresolvable ROLE (card `7b59e981`) — a per-role
 * `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env override merged into a FRESH env object for the real commit call,
 * never `-c user.*` (which would also override an already-resolvable other role) and never `.env()` on an
 * EXISTING instance (the `GIT_TERMINAL_PROMPT` doc above `boundedVaultGit` is about that distinct hazard).
 *
 * **Oversized-file guard** (card 614dfbef): before committing, any staged file above `opts.maxFileBytes`
 * (default `DEFAULT_MAX_VAULT_FILE_BYTES`, ~95MB) is unstaged and warned about instead of committed — see
 * {@link unstageOversizedFiles}. Applies to every caller of this shared path, so a giant file is unstaged
 * before it can enter vault history through either route. This is an AUTOMATIC, unattended path (no human
 * in the loop), which is why it silently unstages rather than warning — contrast `git/writer.ts`'s
 * `GitWriter.commit`, a DELIBERATE human/agent act, which instead WARNS on the same threshold without
 * unstaging (see that method's own doc for the reasoning).
 *
 * @decision 54b839c5 — never collapse this onto one shared ceiling: plumbing calls get
 *  VAULT_GIT_OP_TIMEOUT_MS (15s), working-tree calls (add/commit, the actual hang vector) get
 *  VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS (5min) — one tight ceiling would fail a genuinely-working flush.
 *
 * @decision 68cc29db — never init/stage/commit an operational (LOOM_HOME-rooted) vault dir here — keep
 *  THIS guard AND the pre-disk guards in vault/writer.ts's three write functions, never just one.
 *
 * **Hook/fsmonitor/gpgsign neutralisation + repo pinning** (see {@link VAULT_GIT_SAFETY_CONFIG}'s own
 * doc): every git call this function makes past the initial discovery step carries `-c
 * core.hooksPath=<devNull>`, `-c core.fsmonitor=false`, `-c commit.gpgsign=false`, `-c
 * safe.bareRepository=explicit`, AND `GIT_DIR`/`GIT_WORK_TREE` pinned to the confirmed root (see
 * {@link boundedVaultGitAtConfirmedRoot}) — the commit call itself also passes `--no-verify`. A hostile
 * `vault_write` can no longer plant a `.git/hooks/pre-commit`, a `core.fsmonitor` script, or a
 * `gpg.program` signing hook for this function's next commit to execute, and every mutating call is
 * pinned to exactly the repo this function itself confirmed, never one discoverable by cwd tricks.
 */
export async function commitVault(
  vaultPath: string,
  message: string,
  opts?: { maxFileBytes?: number; deps?: VaultGitDeps; lockAlert?: { db?: Pick<Db, "appendEvent">; projectId?: string }; noteAs?: string },
): Promise<CommitVaultResult> {
  // The vault a git refusal is filed for: a versioner commits at the governing root, not at its vaultPath.
  const noteAs = opts?.noteAs ?? vaultPath;
  const note = (r: VaultGitRefusal | null): void => noteVaultGitRefusal(noteAs, r, "commit_vault", opts?.lockAlert?.projectId);
  // @decision 68cc29db — refuse unconditionally rather than init/stage/commit an operational dir.
  if (isOperationalVaultDir(vaultPath)) {
    console.warn(`[vault-versioner] refusing to git-init/commit operational vault dir: ${vaultPath}`);
    return { committed: false };
  }
  // @decision 35dff468 — refuse a network/device-form vaultPath BEFORE any git discovery call; this is
  // the chokepoint vault/writer.ts's writers call directly with a project's raw, never-revalidated
  // vaultPath — see the decision record.
  if (isUnsafeToCanonicalize(vaultPath)) {
    console.warn(`[vault-versioner] refusing to git-init/commit vault dir using a network/device form (cannot be safely canonicalized): ${vaultPath}`);
    return { committed: false };
  }
  // @decision 70ce37f5 — canonicalize vaultPath ONCE here; every git-plumbing call below must pin
  // GIT_DIR/GIT_WORK_TREE to THIS value, never the raw argument — see the decision record for why git
  // itself refuses a GIT_DIR pinned through a `\\?\<drive>:\...` (or case/junction/8.3) spelling.
  const vaultCanon = canonicalizeForContainment(vaultPath);
  if (!vaultCanon.ok) {
    console.warn(`[vault-versioner] ${vaultPath} commitVault: could not canonicalize vaultPath (${vaultCanon.error}) — skipping this commit rather than risk acting on an unsafe path.`);
    return { committed: false };
  }
  const confirmedRoot = vaultCanon.value;
  const maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_VAULT_FILE_BYTES;
  const deps = opts?.deps ?? {};
  const dead = new Set<string>(); // registered paths that did not answer: not asked again in this commit
  // Two tiers, two bounded instances (same seam, different ceiling) — see this function's own doc for
  // why one shared ceiling is wrong here. A test-injected `deps.timeoutMs` collapses both tiers onto the
  // SAME small value (both `??` fallbacks below are skipped), which is exactly what a hang test wants —
  // real callers never set `deps`, so production always gets the real 15s/5min split.
  const cheapTimeoutMs = deps.timeoutMs ?? VAULT_GIT_OP_TIMEOUT_MS;
  const workTreeTimeoutMs = deps.timeoutMs ?? VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS;
  // DISCOVERY ONLY, deliberately UNPINNED: whether `vaultPath` is a repo, or a subfolder of a larger one,
  // can only be answered by git's own normal upward search. Everything AFTER this step operates on a
  // CONFIRMED root (`vaultPath` itself, in both surviving branches below) and switches to the pinned
  // instance.
  //
  // @decision ffe98495 — never pin GIT_DIR for this discovery step; a genuine subfolder-of-a-bigger-repo
  //  would report "not a repo" and this function would wrongly `git init` a NESTED repo inside it.
  // @decision 306dd105 (round 2) — this probe's catch branch is MESSAGE-CLASSIFIED (isNotAGitRepositoryError
  //  below), so it needs the LOCALE pin, not just the plain discovery instance — see messageClassifiedProbeEnv.
  const { git } = boundedVaultGit(vaultPath, { ...deps, timeoutMs: cheapTimeoutMs }, messageClassifiedProbeEnv());

  // @decision 306dd105 — fail CLOSED here: only an affirmative isNotAGitRepositoryError may count as
  // "not a repo"; any other discovery error skips this commit instead of defaulting to isRepo=false. See
  // the decision record for why the old blanket `.catch(() => false)` was wrong.
  let isRepo: boolean;
  try {
    isRepo = await withTimeout(git.checkIsRepo(), cheapTimeoutMs, "git check-is-repo (vault commit)");
  } catch (e) {
    if (!isNotAGitRepositoryError(e)) {
      console.warn(
        `[vault-versioner] ${vaultPath} commitVault: discovery check-is-repo failed (not a clean "not a ` +
        `git repository" result), so the repository could not be checked — skipping this commit rather than risk initialising a nested repo: ${(e as Error)?.message ?? e}`,
      );
      const disk = await judge(diskRefusalSteps(confirmedRoot));
      note(disk ?? uncheckedVaultGit(confirmedRoot, e));
      return disk ? { committed: false, blockedReason: "untrusted-git" } : { committed: false };
    }
    isRepo = false;
  }
  const root = isRepo
    ? (await withTimeout(git.revparse(["--show-toplevel"]), cheapTimeoutMs, "git rev-parse --show-toplevel (vault commit)").catch(() => "")).trim()
    : "";
  // @decision e96aebf2 — judged on every call, before any init/add/commit; never cache the verdict.
  const refusal = await judge(discoverySteps(confirmedRoot, isRepo, root || null, {
    now: () => { throw new Error("commitVault never asks synchronously"); },
    later: () => withTimeout(git.revparse(["--path-format=absolute", "--git-common-dir"]), cheapTimeoutMs, "git rev-parse --git-common-dir (vault commit)"),
  }));
  const refuse = (r: VaultGitRefusal): CommitVaultResult => {
    note(r);
    return { committed: false, blockedReason: "untrusted-git" };
  };
  // "git says no, but a .git is above" is refused AFTER the outside-vault probe below has had its say: it is
  // still the pre-init check for an enclosing repo, and both of its answers end in this refusal. A probe that
  // FAILS (core.bare=true above: "must be run in a work tree") skips the commit as "could not be checked".
  const afterProbe = !isRepo && refusal?.kind === "redirected" ? refusal : null;
  if (refusal && !afterProbe) return refuse(refusal);
  // A good answer is noted only once the collision check below has passed too (it can say "could not be
  // checked"), and without a repo only once the outside probe has answered.
  if (isRepo) {
    if (root) {
      // @decision 70ce37f5 — compare CANONICALIZED forms here, never raw strings — reuses the ONE
      // canonicalization of vaultPath computed above (confirmedRoot/vaultCanon), never a fresh one.
      const rootCanon = canonicalizeForContainment(root);
      if (!rootCanon.ok) {
        console.warn(
          `[vault-versioner] ${vaultPath} commitVault: could not canonicalize the discovered repo root ` +
          `"${root}" for the externally-managed comparison (${rootCanon.error}) — skipping this commit rather than risk a false match.`,
        );
        return { committed: false };
      }
      const externallyManaged = comparisonKey(rootCanon.value) !== comparisonKey(confirmedRoot);
      if (externallyManaged) {
        // @decision a09b81a0 — an UNRESOLVED subfolder vaultPath (vault/writer.ts's own call shape) lands
        // here; check the REAL root for a collision before treating this as a harmless backoff.
        const rootCollision = checkCodeRepoCollision(root, dead);
        if (rootCollision) {
          refuseCodeRepoCollision(rootCollision.unchecked ? noteAs : vaultPath, root, rootCollision, "commit_vault");
          return { committed: false, blockedReason: "code-repo-collision" };
        }
        // Not committed from here, but a clean answer would clear the root versioner's open refusal.
        const rootConfig = await judge(repoConfigSteps(rootCanon.value, deps));
        if (rootConfig.refusal) return refuse(rootConfig.refusal);
        note(null);
        return { committed: false };
      }
      // else: canonically root === vaultPath — vaultPath IS the confirmed repo root.
    }
    // An empty root never reaches here: judgeVaultDiscovery refused it as unchecked above.
  }
  // else: no repo discoverable anywhere up the chain — vaultPath itself will BECOME the repo root below.

  // @decision e96aebf2 — judge again right before `add` and right before `commit`, ownership included: the
  // `.git` can change while the lock is waited for or a long add runs.
  const rejudge = async (): Promise<CommitVaultResult | null> => {
    const ctx = await resolveVaultRepoContext(confirmedRoot, deps, false);
    if (ctx.refusal) return refuse(ctx.refusal);
    // The `.git` went away or another one appeared above: not the root this call was confirmed for.
    const now = canonicalizeForContainment(ctx.commitPath);
    // @decision e96aebf2 — git data lying elsewhere is judged afresh: a drive that came back is asked again.
    if (gitDataElsewhere(confirmedRoot)) dead.clear();
    if (!now.ok || comparisonKey(now.value) !== comparisonKey(confirmedRoot)) return { committed: false };
    return refuseCollision() ?? configGate();
  };

  // @decision 81ed9147 — judged before every git call that reads file content: `status` runs a clean too.
  // Never cache it; `hookOff` is what the calls after this answer must carry.
  let hookOff: string[] = [];
  let promisor = false;
  const configGate = async (): Promise<CommitVaultResult | null> => {
    const verdict = await judge(repoConfigSteps(confirmedRoot, deps));
    if (verdict.refusal) return refuse(verdict.refusal);
    hookOff = verdict.hookOff;
    promisor = verdict.promisor;
    return null;
  };
  // A partial clone's good answer is known only once git has read what it needed: noting it earlier would
  // clear and re-file a missing-object refusal on every tick.
  const settled = (result: CommitVaultResult): CommitVaultResult => { if (promisor) note(null); return result; };

  // @decision a09b81a0 — never cache this check; consult the live provider on every call so a runtime
  // repoPath rebind or a freshly created project is seen without a daemon restart.
  // @decision 70ce37f5 (round 2) — key on `confirmedRoot`, never raw vaultPath, to close a junction-
  // repoint TOCTOU between this check and the pinned add/commit below — see the decision record.
  const refuseCollision = (): CommitVaultResult | null => {
    const collision = checkCodeRepoCollision(confirmedRoot, dead);
    // A refusal already pending says more (and carries the remedy) than "could not be compared".
    if (!collision || (collision.unchecked && afterProbe)) return null;
    refuseCodeRepoCollision(collision.unchecked ? noteAs : vaultPath, confirmedRoot, collision, "commit_vault");
    return { committed: false, blockedReason: "code-repo-collision" };
  };
  const collided = refuseCollision();
  if (collided) return collided;
  // Before the good answer is noted (it would clear an open repo-config refusal on every tick). A pending
  // `afterProbe` refusal says more, and returns below.
  const configured = afterProbe ? null : await configGate();
  if (configured) return configured;
  if (!refusal && isRepo && !promisor) note(null);

  // @decision 8d49c36c — key this check on the CONFIRMED governing root, never a raw/possibly-
  // nested caller argument; re-check again before the commit call below. The add/commit calls below may
  // route through killableCanonicalRaw ONLY with VAULT_GIT_SAFETY_ARGS as extraConfigArgs (bf11ac3f).
  // @decision 70ce37f5 (round 2) — `confirmedRoot`, not raw vaultPath — same TOCTOU reasoning as the
  // collision check above.
  const quarantineCheck = assertRepoNotQuarantined(confirmedRoot);
  if (!quarantineCheck.ok) {
    console.warn(`[vault-versioner] ${vaultPath} skipping commitVault — ${quarantineCheck.reason}`);
    return { committed: false };
  }

  // Every remaining call operates on the CONFIRMED, CANONICAL root — pin GIT_DIR/GIT_WORK_TREE to it,
  // never the raw vaultPath (see confirmedRoot's own definition above).
  // Built at each use: they carry the latest gate's `hookOff`.
  const pinned = (): BoundedVaultGit => boundedVaultGitAtConfirmedRoot(confirmedRoot, { ...deps, timeoutMs: cheapTimeoutMs }, hookOff).git;
  const working = (): BoundedVaultGit => boundedVaultGitAtConfirmedRoot(confirmedRoot, { ...deps, timeoutMs: workTreeTimeoutMs }, hookOff).git;
  const killableArgs = (): string[] => [...VAULT_GIT_SAFETY_ARGS, ...hookOff.flatMap((c) => ["-c", c])];

  if (!isRepo) {
    // @decision 306dd105 — belt-and-suspenders: before `git init`, also probe the ENCLOSING dir from
    // OUTSIDE `vaultPath` and refuse init when it's itself inside a repo. See the decision record.
    // @decision 306dd105 (round 2) — this probe is ALSO message-classified (isNotAGitRepositoryError
    //  below); same locale pin as the discovery probe above, independently, not inherited from it.
    // @decision 70ce37f5 (round 2) — dirname of `confirmedRoot`, never raw vaultPath: `git init` below
    // runs AT confirmedRoot, so the enclosing-dir probe must match where init actually happens.
    const parentDir = path.dirname(confirmedRoot);
    const { git: outsideGit } = boundedVaultGit(parentDir, { ...deps, timeoutMs: cheapTimeoutMs }, messageClassifiedProbeEnv());
    let enclosingRoot = "";
    try {
      enclosingRoot = (await withTimeout(
        outsideGit.revparse(["--show-toplevel"]),
        cheapTimeoutMs,
        "git rev-parse --show-toplevel (vault commit, outside-vault probe)",
      )).trim();
    } catch (e) {
      if (!isNotAGitRepositoryError(e)) {
        console.warn(
          `[vault-versioner] ${vaultPath} commitVault: outside-vault enclosing-repo probe failed (not a ` +
          `clean "not a git repository" result), so the enclosing folder could not be checked — skipping this commit rather than risk initialising a ` +
          `nested repo: ${(e as Error)?.message ?? e}`,
        );
        note(uncheckedVaultGit(parentDir, e));
        return { committed: false };
      }
      // genuine "not a git repository" from OUTSIDE the vault dir too — safe to git init below.
    }
    if (enclosingRoot) {
      console.warn(
        `[vault-versioner] ${vaultPath} commitVault: refusing to git init — the enclosing directory ` +
        `${parentDir} is itself inside a git repository (${enclosingRoot}); skipping this commit rather ` +
        `than nest a repo inside it.`,
      );
      if (afterProbe) return refuse(afterProbe);
      note(null);
      return { committed: false };
    }
    if (afterProbe) return refuse(afterProbe);
    note(null);
    await withTimeout(pinned().init(), cheapTimeoutMs, "git init (vault commit)");
  }

  // Tracks the call in flight so the warn below names WHICH op hit its bound (mirrors flushSync's own
  // `currentOp` tracking) — this is the section covering the actual named hang vector (add/status/commit).
  let currentOp: { label: string; timeoutMs: number } | undefined;
  // @decision bf11ac3f — hoisted ONCE per call so the add/commit section and the outer lock decision
  // below never disagree within the same commitVault call; still re-consulted fresh on the next call.
  // @decision 70ce37f5 (round 2) — `confirmedRoot`, not raw vaultPath — same TOCTOU reasoning as the
  // collision/quarantine checks above; also keeps this lineage's own enterMergeQuarantine/
  // clearMergeQuarantineByToken calls below keyed on the SAME frozen identity, never a fresh re-walk.
  const mergeEligible = isCommitPathMergeEligible(confirmedRoot, dead);
  // @decision bf11ac3f — kill-confirm + quarantine-on-unconfirmed-kill state, used only when
  // mergeEligible — see the decision record for why the prior bare withTimeout here was unsafe.
  let raisedToken: string | undefined;
  const onTreeDeathSettled = (confirmed: boolean): void => {
    if (confirmed && raisedToken) clearMergeQuarantineByToken(confirmedRoot, raisedToken);
  };
  const quarantineOnUnconfirmedKill = (e: unknown, label: string): void => {
    if (treeDeathUnconfirmed(e)) {
      raisedToken = enterMergeQuarantine(confirmedRoot, "(vault commit)", unconfirmedKillReason(`vault ${label} could not be confirmed dead after a kill: ${shownTail(String((e as Error)?.message ?? e), HOOK_OUTPUT_TAIL)}`));
    }
  };
  const runCommitSequence = async (): Promise<CommitVaultResult> => {
    try {
      // @decision 8d49c36c — visibility only, never a refusal and never built further than a log line: this
      // module's own `git add .` can sweep pre-staged residue into an unattended commit exactly like
      // GitWriter.commit's `add -A` does, but nothing human reviews this path to warn structurally at.
      if (isRepo) {
        // Again here: the lock may have been waited for.
        const beforeStatus = await configGate();
        if (beforeStatus) return beforeStatus;
        currentOp = { label: "git status (pre-add residue check)", timeoutMs: cheapTimeoutMs };
        const preAddStatus = await withTimeout(pinned().status([NESTED_STATUS_FLAG]), cheapTimeoutMs, currentOp.label);
        const preExistingResidue = preAddStatus.files
          .filter((f) => f.index !== " " && f.index !== "?")
          .map((f) => f.path);
        if (preExistingResidue.length > 0) {
          console.warn(
            `[vault-versioner] ${vaultPath} commitVault: ${preExistingResidue.length} file(s) were already ` +
            `staged before this auto-commit's own "git add ." ran and will be swept into it: ` +
            `${preExistingResidue.join(", ")} — possibly an escaped descendant's residue from an earlier ` +
            `quarantine (see git-writer.ts's commit() for the human-facing equivalent of this check).`,
          );
        }
      }
      // @decision a09b81a0 — round 4: the authoritative pause-lease check, placed HERE (inside
      // runCommitSequence, immediately before the mutating "git add .") rather than before the lock is
      // taken. See that decision record's "Round 4: the pause-lease check's placement" section.
      // @decision 70ce37f5 (round 2) — `confirmedRoot`, not raw vaultPath — same TOCTOU reasoning as above.
      if (isVaultAutoCommitPaused(confirmedRoot)) {
        console.warn(`[vault-versioner] ${vaultPath} skipping commitVault — an advisory pause lease is held (card 614dfbef).`);
        return { committed: false, blockedReason: "paused" };
      }
      const beforeAdd = await rejudge();
      if (beforeAdd) return beforeAdd;
      // @decision bf11ac3f — merge-eligible (this vault IS a registered project's own repoPath too) goes
      // through the kill-confirmed path, never the plain withTimeout below — see the decision record.
      const killable = async (args: string[], label: string): Promise<void> => {
        try {
          await killableCanonicalRaw(
            confirmedRoot, args, workTreeTimeoutMs, label,
            killableVaultGitFactory(confirmedRoot, deps), pinnedVaultGitEnv(confirmedRoot), onTreeDeathSettled,
            confirmedRoot, killableArgs(),
          );
        } catch (e) {
          quarantineOnUnconfirmedKill(e, label);
          throw e;
        }
      };
      const staging = async (args: string[], label: string): Promise<void> => {
        currentOp = { label, timeoutMs: workTreeTimeoutMs };
        if (mergeEligible) await killable(args, label);
        else await withTimeout(working().raw(args), workTreeTimeoutMs, label);
      };
      const ask = async (args: string[], label: string): Promise<string> => {
        currentOp = { label, timeoutMs: cheapTimeoutMs };
        return withTimeout(pinned().raw(args), cheapTimeoutMs, label);
      };
      const { links } = gitlinks(await ask(NESTED_LIST_ARGS, "git ls-files (nested repositories)"));
      const skip = links.length === 0 ? [] : unmovedRepos(confirmedRoot, links, await ask(CHANGED_ARGS, "git diff-files (moved nested repositories)"));
      if (skip.length === 0) {
        currentOp = { label: "git add .", timeoutMs: workTreeTimeoutMs };
        if (mergeEligible) await killable(["add", "."], currentOp.label);
        else await withTimeout(working().add("."), workTreeTimeoutMs, currentOp.label);
      } else {
        const around = stageArgsAround(skip, ["add"]);
        try { await staging(around.args, "git add (around nested repositories)"); } finally { around.dispose(); }
      }
      currentOp = { label: "git status", timeoutMs: cheapTimeoutMs };
      const status = await withTimeout(pinned().status([NESTED_STATUS_FLAG]), cheapTimeoutMs, currentOp.label);
      if (status.files.length === 0) return settled({ committed: false });
      const skipped = await unstageOversizedFiles(pinned(), confirmedRoot, status.files, maxFileBytes, cheapTimeoutMs);
      // NOTE: an unstaged file does NOT disappear from `git status` (it just reverts to untracked/modified),
      // so re-querying status here would still see it and wrongly think there's something left to commit.
      // Comparing counts against the ORIGINAL staged set is the correct "anything real left?" check.
      if (skipped.length >= status.files.length) return settled({ committed: false }); // everything staged was oversized — nothing left to commit
      currentOp = { label: "git commit", timeoutMs: workTreeTimeoutMs };
      // @decision ffe98495 — `--no-verify` on EVERY commit here, identity-fallback branch or not; belt-
      // and-suspenders on top of boundedVaultGit's hooksPath override (see that constant's own doc).
      // @decision 2267e8fa (card 7b59e981) — PER-ROLE env overrides now, never a shared `-c user.*` pair; merged into the
      // real commit's own explicit env below, never spliced into argv.
      const identityEnv = await resolveGitIdentityFallbackArgs(
        confirmedRoot, cheapTimeoutMs, deps.identityProbeGitFactory ?? deps.gitFactory ?? identityProbeVaultGit, pinnedVaultGitEnv(confirmedRoot),
      );
      const beforeCommit = await rejudge();
      if (beforeCommit) return beforeCommit;
      // @decision 8d49c36c — re-check right before the real commit call, AFTER resolveGitIdentityFallbackArgs
      // (its own `git var` subprocesses can take ~15s and would otherwise widen the window this check closes).
      const recheck = assertRepoNotQuarantined(confirmedRoot);
      if (!recheck.ok) {
        console.warn(`[vault-versioner] ${vaultPath} skipping commitVault (quarantined mid-call, after add) — ${recheck.reason}`);
        return { committed: false };
      }
      // @decision 81ed9147 — never run `commit` with nothing to commit: it prints the long status, which
      //  starts a git inside every nested repository. `--allow-empty` closes the gap after this check.
      const headBefore = (await ask(HEAD_ARGS, "git rev-parse HEAD (before commit)")).trim();
      if ((await ask(UNMERGED_ARGS, "git ls-files -u")) !== "") throw new Error("the index still has unmerged files, so nothing is committed");
      const merging = (await ask(MERGE_HEAD_ARGS, "git rev-parse MERGE_HEAD")).trim() !== "";
      if (!merging && (await ask(stagedArgs(headBefore), "git diff-index (anything staged)")) === "") return settled({ committed: false });
      currentOp = { label: "git commit", timeoutMs: workTreeTimeoutMs };
      const commitArgs = ["commit", "--no-verify", "--allow-empty", "-m", message];
      // @decision bf11ac3f — same kill-confirmed branching as the "git add ." call above.
      if (mergeEligible) {
        try {
          await killableCanonicalRaw(
            confirmedRoot, commitArgs, workTreeTimeoutMs, currentOp.label,
            killableVaultGitFactory(confirmedRoot, deps), { ...pinnedVaultGitEnv(confirmedRoot), ...identityEnv }, onTreeDeathSettled,
            confirmedRoot, killableArgs(),
          );
        } catch (e) {
          quarantineOnUnconfirmedKill(e, currentOp.label);
          throw e;
        }
      } else {
        // @decision 2267e8fa (card 7b59e981) — a fresh one-off instance ONLY when a fallback is actually needed and no
        // test gitFactory is in play (a test fake never receives env anyway) — `working()` is left
        // without an `.env()` mutation.
        const commitGit = (Object.keys(identityEnv).length > 0 && !deps.gitFactory)
          ? boundedSimpleGit(confirmedRoot, workTreeTimeoutMs, { ...pinnedVaultGitEnv(confirmedRoot), ...identityEnv }, undefined, VAULT_GIT_SAFETY_UNSAFE, [...VAULT_GIT_SAFETY_CONFIG, ...hookOff])
          : working();
        await withTimeout(commitGit.raw(commitArgs), workTreeTimeoutMs, currentOp.label);
      }
      const headAfter = (await ask(HEAD_ARGS, "git rev-parse HEAD (after commit)")).trim();
      return settled({ committed: headAfter !== headBefore });
    } catch (err) {
      if (promisor && isMissingObjectError(err)) return refuse(missingObjectRefusal(confirmedRoot));
      // Closing the observability gap named above: before this fix a hung commit wedged the caller
      // forever with nothing in the logs; now it's bounded AND visible. Still rethrows — see this
      // function's own doc for why a bound expiry here stays a rejection rather than a swallowed `false`.
      console.warn(
        `[vault-versioner] ${vaultPath} commitVault's "${currentOp?.label}" call FAILED (bound ${currentOp?.timeoutMs}ms) — ` +
        `a real user edit may sit uncommitted until the next auto-commit tick: ${(err as Error)?.message ?? err}`,
      );
      throw err;
    }
  };
  // @decision a09b81a0 — round 3: take the SAME canonical index lock a real merge/GitWriter write for this
  // repo would, whenever merge-eligible (isCommitPathMergeEligible — see that function's own doc for a
  // known gap this does NOT close: a project bound to a no-.git subfolder of this root).
  //
  // `confirmedRoot` here is the CONFIRMED governing root (see above). `withCanonicalIndexLock` re-checks
  // quarantine itself (AFTER acquiring the lock, which the pre-check above cannot see) — translate that
  // into commitVault's own established graceful quarantine-backoff shape rather than letting a new throw
  // type escape this function.
  //
  // @decision 62c4953a — `checkIndexLock:true`: whenever `mergeEligible` this IS the same canonical index
  // a real merge/GitWriter write would hit; translate to the SAME graceful backoff as quarantine below.
  // @decision 70ce37f5 (round 2) — `confirmedRoot`, not raw vaultPath: this lock key must stay the SAME
  // frozen identity every other check in this call used, never a fresh re-walk of a possibly-moved
  // junction/case/device-form spelling.
  // Outside the index lock: a repack does not touch the index and can take long.
  const packed = async (result: CommitVaultResult): Promise<CommitVaultResult> => {
    if (result.committed) await packAfterCommit(confirmedRoot, hookOff, deps);
    return result;
  };
  if (mergeEligible) {
    try {
      return await packed(await withCanonicalIndexLock(confirmedRoot, runCommitSequence, { checkIndexLock: true }));
    } catch (err) {
      if (err instanceof RepoQuarantinedError) {
        console.warn(`[vault-versioner] ${vaultPath} skipping commitVault — ${err.message}`);
        return { committed: false };
      }
      if (err instanceof CanonicalIndexLockPresentError) {
        // Call the alert HERE: this refusal returns {committed:false} rather than throwing, so the outer
        // catch in commit()/flushSync() never sees it. maybeAlertStaleVaultLock has its own staleness
        // threshold + per-lock-instance dedupe, so this is safe on every debounced retry.
        maybeAlertStaleVaultLock(confirmedRoot, opts?.lockAlert ?? {}, err);
        if (shouldWarnIndexLockPresent(vaultPath)) {
          console.warn(`[vault-versioner] ${vaultPath} skipping commitVault — ${err.message}`);
        }
        return { committed: false };
      }
      throw err;
    }
  }
  return packed(await runCommitSequence());
}

/**
 * Resolve a project's `vaultPath` to the git context that GOVERNS its history. Three real layouts:
 *  - **No repo** → we own it: `commitPath` is the vault folder itself (we git-init + commit there).
 *  - **Plain git repo** (vault IS the repo root, OR a SUBFOLDER of a larger plain repo) → no real
 *    external auto-committer, so we keep per-edit history ourselves: `commitPath` is the DETECTED
 *    repo ROOT and we commit there. Keying to the root (not the subfolder) is what lets N project
 *    vaults that are sibling subfolders of ONE repo collapse to a single root watcher.
 *  - **Obsidian-Git-managed repo** → a real external auto-committer already owns history, so we
 *    BACK OFF (`externallyManaged: true`) to avoid double-committing.
 *
 * @decision 509716cc — never detect Obsidian-Git management by "subfolder ≠ root" — that backs off for
 *  every subfolder of any plain repo, not just an Obsidian-Git-managed one. The `.obsidian/plugins/
 *  obsidian-git` marker is deterministic and cheap (one fs.existsSync); use that instead.
 */
function resolveVaultRepoContext(vaultPath: string, deps: VaultGitDeps = {}, judgeConfig = true): Promise<VaultRepoContext> {
  return judge(contextSteps(vaultPath, deps, judgeConfig));
}

/** `judgeConfig`: also judge the repository's own config, where the vault would be committed. */
function* contextSteps(vaultPath: string, deps: VaultGitDeps, judgeConfig = true, dead?: Set<string>): Judging<VaultRepoContext> {
  const blocked = (refusal: VaultGitRefusal) => ({ commitPath: vaultPath, externallyManaged: false, refusal });
  // A folder that is not there (moved, unplugged) cannot be asked: git's own instance would throw on it.
  if (!fs.existsSync(vaultPath)) return blocked(uncheckedVaultGit(vaultPath, "the folder is not there"));
  const probe = vaultProbe(vaultPath, deps);
  let isRepo: boolean;
  try {
    isRepo = yield probe.isRepo;
  } catch (e) {
    // @decision e96aebf2 — a failed or timed-out git is never "no repository": no init follows from it.
    if (!isNotAGitRepositoryError(e)) return blocked((yield* diskRefusalSteps(vaultPath)) ?? uncheckedVaultGit(vaultPath, e));
    isRepo = false;
  }
  let root = "";
  if (isRepo) {
    try {
      root = ((yield probe.root) as string).trim();
    } catch { /* judged below as "git named no work tree" */ }
  }
  const refusal = yield* discoverySteps(vaultPath, isRepo, root || null, probe.common);
  if (refusal) return blocked(refusal);
  // No root: no repo → we git-init it (or git denies the folder's own `.git`, which the commit still uses).
  const commitPath = root ? path.resolve(root) : vaultPath;
  // Obsidian-Git-managed → a real external auto-committer owns history; back off (no double-commit).
  const obsidianGitMarker = path.join(commitPath, ".obsidian", "plugins", "obsidian-git");
  const ctx: VaultRepoContext = { commitPath, externallyManaged: root !== "" && fs.existsSync(obsidianGitMarker) };
  // Only a vault that would be committed: a barred one has its own, better reason.
  if (!judgeConfig || vaultWatchBar(vaultPath, ctx, dead)) return ctx;
  const config = yield* repoConfigSteps(commitPath, deps);
  return config.refusal ? blocked(config.refusal) : ctx;
}

interface VaultRepoContext { commitPath: string; externallyManaged: boolean; refusal?: VaultGitRefusal }

type WatchBar =
  | { why: "operational" | "externally-managed" | "ancestor" }
  | { why: "code-repo"; collision: CodeRepoCollision };

/**
 * May this resolved vault be watched, and committed at `ctx.commitPath`? `null`: yes. A refused context is
 * watched on the vault folder only and commits nothing, so nothing about its commit root is judged yet.
 *
 * @decision e96aebf2 — the ONE answer for boot and for a recovery: a vault with no watcher after a healthy
 * boot must not get one after a repair.
 */
function vaultWatchBar(vaultPath: string, ctx: VaultRepoContext, dead?: Set<string>): WatchBar | null {
  if (isOperationalVaultDir(vaultPath) || isOperationalVaultDir(ctx.commitPath)) return { why: "operational" };
  if (ctx.refusal) return null;
  const collision = checkCodeRepoCollision(ctx.commitPath, dead);
  // An unchecked one is no bar to watching: every commit and flush checks again.
  if (collision && !collision.unchecked) return { why: "code-repo", collision };
  if (ctx.externallyManaged) return { why: "externally-managed" };
  return isUnrecognizedAncestorRoot(vaultPath, ctx.commitPath) ? { why: "ancestor" } : null;
}

export type VaultGitTargetResult =
  | { ok: true; repoPath: string }
  | { ok: false; reason: "no-vault" | "no-repo" | "externally-managed" | "operational-dir" | "untrusted-git" | "code-repo" };

/**
 * Resolve a project's vault to the git repo a WRITE lever (the companion `git-push` capability) may
 * commit/push to — reusing `resolveVaultRepoContext` (the SAME resolution the auto-committer itself
 * uses, so a companion push can never disagree with what Loom already considers "the vault's repo": a
 * vault may be a subfolder of a larger repo, and sibling project vaults can share ONE governing root —
 * see `startVaultVersioners`'s own dedupe-by-root doc). Read-only — never mutates, never `git init`s.
 *
 * Unlike `resolveVaultRepoContext` (whose caller git-inits a bare vault folder itself), this checks
 * whether the resolved `commitPath` is ACTUALLY a repo yet and REFUSES (`"no-repo"`) if not — a
 * companion-facing write lever must never silently create a new git repository on the host on the
 * owner's behalf; that host-write is out of scope for "commit to an EXISTING repo." Also refuses
 * (`"externally-managed"`) when the resolved repo is Obsidian-Git-managed — a real external
 * auto-committer already owns that history, mirroring `VaultVersioner`'s own backoff.
 *
 * @decision f9360c84 — also refuses (`"operational-dir"`) on `vaultPath` OR its resolved governing root
 * (reused `isOperationalVaultDir`) — checked on the raw path first, before any git call, matching
 * `startVaultVersioners`'s own dual check.
 */
export async function resolveVaultGitTarget(vaultPath: string, deps: VaultGitDeps = {}): Promise<VaultGitTargetResult> {
  const trimmed = vaultPath?.trim();
  if (!trimmed) return { ok: false, reason: "no-vault" };
  if (isOperationalVaultDir(trimmed)) return { ok: false, reason: "operational-dir" };
  // A nonexistent `trimmed` can never be a repo (there is nothing to resolve, let alone push to) — refuse
  // it the same clean way as "exists but isn't a repo yet" rather than letting resolveVaultRepoContext's
  // simple-git construction throw: `boundedSimpleGit` refuses to even construct against a directory that
  // isn't there (`GitConstructError: Cannot use simple-git on a directory that does not exist`), which
  // would otherwise surface as an uncaught rejection to this function's only caller (the companion
  // git-push capability, which does not wrap this call in a try/catch).
  if (!fs.existsSync(trimmed)) return { ok: false, reason: "no-repo" };
  // The push target runs no clean: the config judgement covers the automatic commit only.
  const ctx = await resolveVaultRepoContext(trimmed, deps, false);
  if (isOperationalVaultDir(ctx.commitPath)) return { ok: false, reason: "operational-dir" };
  // @decision e96aebf2 — a push target is an outward write: never return one on an untrusted answer.
  if (ctx.refusal) return { ok: false, reason: "untrusted-git" };
  // The committer's own ownership answer: a push of another project's repo is as much a write to it.
  const collision = checkCodeRepoCollision(ctx.commitPath);
  if (collision) {
    refuseCodeRepoCollision(trimmed, ctx.commitPath, collision, "commit_vault");
    return { ok: false, reason: "code-repo" };
  }
  if (ctx.externallyManaged) return { ok: false, reason: "externally-managed" };
  const { git, timeoutMs } = boundedVaultGit(ctx.commitPath, deps);
  const isRepo = await withTimeout(git.checkIsRepo(), timeoutMs, "git check-is-repo (vault git target)").catch(() => false);
  if (!isRepo) return { ok: false, reason: "no-repo" };
  return { ok: true, repoPath: ctx.commitPath };
}

/** Default advisory pause duration (10 min) — enough for a typical git-surgery sequence (untrack files,
 *  rewrite `.gitignore`, verify) without leaving a forgotten lease active indefinitely. */
const DEFAULT_VAULT_PAUSE_MS = 10 * 60_000;
/** Hard ceiling on any requested pause — the lease is meant to be SHORT-LIVED (card 614dfbef); clamping a
 *  mistaken huge duration keeps a caller from silencing auto-commit for good. */
const MAX_VAULT_PAUSE_MS = 30 * 60_000;

const PAUSE_LEASE_FILENAME = "loom-vault-pause.json";

/**
 * Resolve the REAL git dir for `commitPath` — `.git` itself when it's a plain directory (the ordinary
 * case), or the private gitdir a linked WORKTREE's `.git` FILE points at (`gitdir: <path>`). Returns
 * `null` when `commitPath` isn't a git repo at all (no `.git` of either shape): there is no lease to
 * write or read, so the caller must skip it rather than create a nested `.git` directory that would
 * make a non-repo path look like a repo to `isGitRepo`-style checks and worktree cleanup (card 40dd6b62).
 * Never creates anything — pure resolution. DELIBERATELY NOT `git/repo-lock.ts`'s `resolveGitDirsSync`
 * (card 25389c3c): a pause lease is scoped to THIS checkout's own `privateDir`, never indirected through a
 * linked worktree's `commonDir` — the lease must not leak across worktrees sharing one common git dir.
 *
 * Resolves `commitPath` to its git TOPLEVEL first (`resolveGitToplevelSync`, shared with
 * `canonicalRepoLockKey`), rather than statting `<commitPath>/.git` directly: a GitWriter op's own
 * `pauseVaultAutoCommit(this.repoPath)` passes the project's BOUND path, which for a subdir-bound project
 * (no `.git` of its own) used to resolve to nothing here — the pause silently no-opped — while
 * `VaultVersioner`'s own tick checks the lease at the resolved TOPLEVEL root. Walking up first means both
 * sides land on the SAME `.git`.
 *
 * KNOWN, ACCEPTED TRADEOFF: `commitPath` need not itself be inside any repo at all — if it happens to sit
 * nested under some UNRELATED ancestor directory that IS a git repo (a dotfiles-managed home directory, an
 * accidental `git init` somewhere up the tree), this now resolves to THAT ancestor's `.git` instead of
 * `null`, and a pause lease can land in a repo that has nothing to do with this vault. Not guarded against:
 * distinguishing "the intended enclosing repo" from "a coincidental unrelated ancestor" isn't resolvable
 * from filesystem structure alone, and the failure mode is a harmless stray lease FILE in that repo's own
 * `.git` — never a corruption of its history. The case this function exists for — a subdir genuinely
 * inside the SAME physical repo as its vault's toplevel — is unaffected.
 *
 * @decision 7673d096 — never stat `<commitPath>/.git` directly here again; always resolve the toplevel
 * first, or this function silently no-ops for a subdir-bound repoPath.
 *
 * **Exported (card 227d9f0b round 2)** so {@link detectStaleVaultLock}/{@link maybeAlertStaleVaultLock}
 * reuse this SAME gitfile-aware resolution for the stale-lock path + its dedupe marker, rather than a
 * second, worktree-blind `path.join(commitPath, ".git", …)` — see those functions' own docs.
 */
export function resolveLeaseGitDir(commitPath: string): string | null {
  const toplevel = resolveGitToplevelSync(commitPath);
  const gitPath = path.join(toplevel, ".git");
  let stat: fs.Stats;
  try { stat = fs.statSync(gitPath); } catch { return null; } // no .git at all — not a repo, nothing to pause
  if (stat.isDirectory()) return gitPath;
  // Linked worktree: .git is a FILE containing `gitdir: <path>` — resolve to that real private gitdir
  // rather than mkdirSync-ing over the file itself (which would throw).
  // @decision d7b1c969 — bounded regular-only read (a FIFO `.git` must never block the commit tick); a
  // refusal is "not a usable repo", i.e. no lease — the same outcome as an unreadable file always had.
  const pointerRead = readGitPointerFileSync(gitPath);
  if (!pointerRead.ok) return null;
  const m = pointerRead.text.match(/^gitdir:\s*(.+?)\s*$/m);
  if (!m || !m[1]) return null; // not the worktree .git file shape we expect
  const privateDir = path.resolve(toplevel, m[1]);
  return fs.existsSync(privateDir) ? privateDir : null;
}

/** Lease path for an already-resolved real git dir — inside `.git/` (or a linked worktree's private
 *  gitdir), so (a) chokidar's own ignore pattern (`(^|[/\\])\.git([/\\]|$)`, see `start()` below) means
 *  writing/removing it never itself triggers a spurious auto-commit cycle, and (b) it is never
 *  git-tracked (can't land in vault history). Takes the resolved git dir, never `commitPath` directly —
 *  see {@link resolveLeaseGitDir}. */
function pauseLeasePath(gitDir: string): string {
  return path.join(gitDir, PAUSE_LEASE_FILENAME);
}

/** Opaque per-op handle returned by {@link pauseVaultAutoCommit} — pass it back to
 *  {@link resumeVaultAutoCommit} so a resume only ever clears the lease IT holds. */
export type VaultPauseToken = string;

/** One holder's entry in the multi-holder lease set (card `6e6b342d`) — see that function's own doc. */
interface VaultPauseLeaseEntry { token: string; until: number; }

function isLeaseEntry(v: unknown): v is VaultPauseLeaseEntry {
  const e = v as Partial<VaultPauseLeaseEntry> | null;
  return !!e && typeof e.token === "string" && typeof e.until === "number";
}

/** Thrown by {@link readLeaseEntries} for a TRANSIENT I/O failure reading the lease file (e.g. Windows
 *  EBUSY/EPERM on a file another process briefly holds open) — distinct from genuine content CORRUPTION
 *  (bad JSON / wrong shape). {@link pauseVaultAutoCommit} (card `6e6b342d` Minor 3) must tell these apart:
 *  content corruption safely starts fresh (today's overwrite posture — there was never a trustworthy
 *  holder set to preserve), but an I/O error reveals NOTHING about what's actually in the file — treating
 *  it as "empty" would silently DROP every real holder's entry on a purely transient glitch. */
class LeaseReadIoError extends Error {}

/**
 * Read the lease set at an already-resolved `gitDir`. A MISSING file reads as "no holders" (`[]`) — the
 * ordinary case. A file that exists but fails to `JSON.parse`, or parses to something whose `leases` isn't
 * an array, is CORRUPT — throws a plain `Error`, so callers can tell "no holders" apart from "corrupt,
 * leave it alone" (card `6e6b342d` — {@link isVaultAutoCommitPaused}/{@link resumeVaultAutoCommit} each
 * need that distinction to preserve their pre-existing corrupt-file posture). A file that exists but
 * cannot be READ at all (e.g. a transient Windows EBUSY/EPERM) throws {@link LeaseReadIoError} instead —
 * a DIFFERENT failure the content checks above can never produce, since they require a successful read
 * first. An entry failing {@link isLeaseEntry} is dropped rather than failing the whole read — one
 * malformed holder shouldn't blind the check to every other real one.
 */
function readLeaseEntries(gitDir: string): VaultPauseLeaseEntry[] {
  const p = pauseLeasePath(gitDir);
  let text: string;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return []; // no file at all — ordinary, ≠ an error
    throw new LeaseReadIoError((e as Error)?.message ?? String(e));
  }
  const raw = JSON.parse(text) as { leases?: unknown };
  if (!Array.isArray(raw?.leases)) throw new Error("vault pause lease file: \"leases\" is not an array");
  return raw.leases.filter(isLeaseEntry);
}

/**
 * Replace the lease set at `gitDir` with exactly `entries` — ATOMIC (card `6e6b342d`): written to a
 * sibling `.tmp-<pid>-<uuid>` file first, then `renameSync`'d over the real path, so a crash mid-write
 * can never leave a torn/partial JSON file for a concurrent reader (`fsync` is deliberately skipped — this
 * is an advisory, best-effort mechanism; losing the last few ms of a write on a hard power-cut is
 * acceptable, a torn read is not). An orphaned `.tmp-*` file left by a crash BETWEEN the write and the
 * rename is harmless — nothing ever reads that path, it just sits unused next to the real lease file.
 * An empty `entries` REMOVES the file entirely (mirrors the pre-`6e6b342d` single-entry behavior) rather
 * than writing `{"leases":[]}`, so `fs.existsSync` stays a valid cheap "any holder at all" probe for test
 * fixtures that still check for the file's bare presence.
 */
function writeLeaseEntries(gitDir: string, entries: VaultPauseLeaseEntry[]): void {
  const p = pauseLeasePath(gitDir);
  if (entries.length === 0) {
    try { fs.rmSync(p); } catch { /* already gone */ }
    return;
  }
  const tmp = `${p}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify({ leases: entries }));
  fs.renameSync(tmp, p);
}

/** @decision 614dfbef — never treat this as a real lock — it only stops VaultVersioner's own commit tick;
 *  nothing else is blocked from touching the repo. Never let a caller request an unbounded pause; clamp
 *  to MAX_VAULT_PAUSE_MS so a mistaken huge duration can't silence auto-commit for good.
 * @decision 237d1899 — never resolve a resume by bare presence of the lease file — always check the
 *  token, or op A's `finally` can clear a lease a different, still-running op B re-paused concurrently.
 * @decision 6e6b342d — the lease is a multi-holder SET, never a single overwritable entry; a second
 *  concurrent pauser must never clobber the first's entry out of the file.
 * @decision 6e6b342d (Minor 3) — a CONTENT corruption safely starts fresh; a transient I/O error
 *  ({@link LeaseReadIoError}) instead skips the write — this op's own pause fails open rather than
 *  risking a silent drop of every other holder's entry on a passing glitch. */
export function pauseVaultAutoCommit(commitPath: string, durationMs = DEFAULT_VAULT_PAUSE_MS): VaultPauseToken {
  const clamped = Math.max(0, Math.min(durationMs, MAX_VAULT_PAUSE_MS));
  const token = randomUUID();
  try {
    const gitDir = resolveLeaseGitDir(commitPath);
    // No git dir at all → nothing to pause; never create one just to hold the lease (card 40dd6b62).
    if (gitDir) {
      const now = Date.now();
      let existing: VaultPauseLeaseEntry[] | undefined;
      try {
        existing = readLeaseEntries(gitDir);
      } catch (e) {
        if (e instanceof LeaseReadIoError) {
          console.warn(
            `[vault-versioner] ${commitPath} pauseVaultAutoCommit: transient I/O error reading the lease ` +
            `file (${e.message}) — refusing to write (would silently drop any other holder's entry); this ` +
            `op's own pause fails open.`,
          );
          existing = undefined; // signal: do not write at all
        } else {
          existing = []; // genuine content corruption — safe to start fresh, unchanged from before 6e6b342d
        }
      }
      if (existing !== undefined) {
        const unexpired = existing.filter((e) => e.until > now);
        writeLeaseEntries(gitDir, [...unexpired, { token, until: now + clamped }]);
      }
    }
  } catch { /* best-effort — never throws into the caller's git-surgery flow */ }
  return token;
}

/**
 * End an advisory pause early (the surgery finished before the lease would have expired anyway).
 *
 * **Resume-only-if-mine (card 237d1899), now by REMOVING one entry from the holder set (card `6e6b342d`)
 * rather than deleting the whole file:** when `token` is passed, ONLY the entry carrying that exact token
 * is dropped — any OTHER holder's entry (a different op, still mid-surgery) survives untouched, so op A's
 * `finally` can never clear a lease op B is still relying on. `token` is OPTIONAL for back-compat with a
 * caller that never re-paused mid-op and with direct test setup — omitting it clears the WHOLE set
 * unconditionally (the pre-`6e6b342d` single-entry behavior), so only pass no token when you know you are
 * the lease's only possible holder. Every real GitWriter/merge/batch-ff op always passes the token
 * `pauseVaultAutoCommit` gave it. A missing lease file is a no-op. A file that exists but is CORRUPT is
 * ALSO a no-op that leaves the file untouched — same posture as the pre-`6e6b342d` design (a parse failure
 * never attempted a write-back either) — best-effort: never throws.
 */
export function resumeVaultAutoCommit(commitPath: string, token?: VaultPauseToken): void {
  try {
    const gitDir = resolveLeaseGitDir(commitPath);
    if (!gitDir) return; // no git dir — nothing was ever paused here
    let entries: VaultPauseLeaseEntry[];
    try { entries = readLeaseEntries(gitDir); } catch { return; } // corrupt — leave it exactly as-is
    const remaining = token === undefined ? [] : entries.filter((e) => e.token !== token);
    writeLeaseEntries(gitDir, remaining);
  } catch { /* no lease, unreadable, or already gone — fine */ }
}

/** Whether ANY unexpired holder exists for `commitPath`'s lease set. A missing, unreadable, malformed, or
 *  all-expired lease all read as "not paused" — fail-open toward committing rather than getting silently
 *  stuck paused forever on a corrupt lease file (unchanged posture from the pre-`6e6b342d` single-entry
 *  design — see {@link readLeaseEntries} for exactly what counts as "corrupt" here). */
function isVaultAutoCommitPaused(commitPath: string): boolean {
  try {
    const gitDir = resolveLeaseGitDir(commitPath);
    if (!gitDir) return false;
    const now = Date.now();
    return readLeaseEntries(gitDir).some((e) => e.until > now);
  } catch { return false; }
}

/**
 * Auto-commits a project's vault so doc rewrites are never truly lost (§7). Debounces writes and commits
 * at idle. Resolves the vault to its GOVERNING repo root (see `resolveVaultRepoContext`) and watches +
 * commits THERE — so a vault that is a subfolder of a plain repo gets per-edit history at the repo root,
 * while a vault folder that is its own repo root (or has no repo) is watched/committed in place. Backs
 * off ONLY for an Obsidian-Git-managed repo (a real external auto-committer owns its history).
 *
 * @decision f48ee77d — never add a push call anywhere in this versioner — pushing is a HUMAN-only trust
 *  boundary in Loom (git/writer.ts's GitWriter.push()), and this runs unattended off any filesystem event.
 *  Surface an unpushed backlog via checkVaultPushStatus/VaultPushStatusWatcher, never by pushing automatically.
 */
/** Above this many watched entries, `start()` logs a one-time visibility warning (card 39ceb732 Lever 4) —
 *  see {@link VaultVersioner.warnIfLarge}. Not a cap: nothing is skipped or throttled at this size. */
const LARGE_VAULT_WATCH_WARN_THRESHOLD = 20_000;

/**
 * Default bound for {@link VaultVersioner.whenReady} (card 86b41129). Chokidar's initial scan is a
 * readdir walk, not a git op, so this doesn't need to be in {@link VAULT_GIT_OP_TIMEOUT_MS}'s league —
 * but a vault at or above {@link LARGE_VAULT_WATCH_WARN_THRESHOLD} entries still does real, uncapped I/O
 * per entry, so this leaves real headroom above a small/typical vault's sub-second scan. Test-only
 * override via the constructor (same shape as `watchWarnThreshold`/`gitDeps`) — real callers never pass one.
 */
const WHEN_READY_TIMEOUT_MS = 60_000;

export class VaultVersioner {
  private git: BoundedVaultGit;
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private externallyManaged = false;
  /** Set when `start()` could not trust git's answer: the vault folder is watched and re-resolved per tick. */
  private refusal?: VaultGitRefusal;
  private stopped = false;
  /** Set once another versioner watches the same governing root: this one then does nothing. */
  private retired = false;
  /** The folder we actually watch + commit — the governing repo ROOT, resolved in `start()`. */
  private commitPath: string;
  /** Resolves once chokidar's initial scan completes ("ready") — see {@link whenReady}. Never rejects
   *  (see `start()`'s "error" listener doc) — a pre-ready error is tracked separately via
   *  {@link preReadyError} so a rejected-and-unobserved promise can never trigger an unhandled rejection
   *  in production, where nothing calls {@link whenReady}. */
  private readyPromise?: Promise<void>;
  /** Set true the instant chokidar's real "ready" fires — lets {@link preReadyError} distinguish "this
   *  error happened before we were ready" from "this happened after, and doesn't matter to whenReady()". */
  private ready = false;
  /** The most recent watcher "error" seen BEFORE `ready` flipped true, if any — see {@link whenReady}. */
  private preReadyError?: Error;
  /** The matcher passed to chokidar as `ignored` — retained so {@link hasUnexcludedTopLevelEntry} can
   *  reuse it (never a second, possibly-divergent copy of the exclusion logic). */
  private matcher?: (p: string) => boolean;

  constructor(
    private vaultPath: string,
    private debounceMs = 5000,
    /** Test-only override for {@link LARGE_VAULT_WATCH_WARN_THRESHOLD} — real callers never pass this
     *  (same override-for-testability shape as `commitVault`'s `opts.maxFileBytes`; a real threshold this
     *  large would need a slow, wasteful real fixture to exercise the warning path at all). */
    private watchWarnThreshold = LARGE_VAULT_WATCH_WARN_THRESHOLD,
    /** Test-only bounded-git injection seam (card 509716cc) — real callers never pass this; see
     *  {@link VaultGitDeps}. */
    private gitDeps: VaultGitDeps = {},
    /** Test-only override for {@link WHEN_READY_TIMEOUT_MS} (card 86b41129) — real callers never pass
     *  this; lets a test force {@link whenReady}'s bound down to milliseconds instead of waiting out a
     *  real 60s timeout to prove the timeout path names its failure. */
    private whenReadyTimeoutMs = WHEN_READY_TIMEOUT_MS,
    /** Card 227d9f0b — optional: lets `commit()`/`flushSync()` file a durable, owner-visible
     *  `vault_index_lock_stale` event when they detect a stale `.git/index.lock` (see
     *  `maybeAlertStaleVaultLock`). Appended at the tail so every pre-existing positional test
     *  construction stays byte-identical; absent in all of them, so the alert path is a silent no-op
     *  there — never required for correctness. */
    private lockAlert?: { db?: Pick<Db, "appendEvent">; projectId?: string },
  ) {
    this.commitPath = vaultPath;
    this.git = boundedVaultGit(vaultPath, gitDeps).git;
  }

  /** The resolved governing repo root this instance watches + commits (valid after `start()`). */
  get commitRoot(): string {
    return this.commitPath;
  }

  /** The project id this instance's lock-alert events are stamped with, if any (card 227d9f0b) — read
   *  by `startVaultVersioners`' own caller to wire `VaultPushStatusWatcher`'s proactive check per path. */
  get projectId(): string | undefined {
    return this.lockAlert?.projectId;
  }

  /** `resolved`: the caller's own answer (the boot's), so what it judged is what gets watched. */
  async start(resolved?: VaultRepoContext): Promise<void> {
    this.stopped = false;
    await this.arm(resolved ?? await resolveVaultRepoContext(this.vaultPath, this.gitDeps));
    // @decision e96aebf2 — every refusal retries: a repair may touch no watched file.
    if (this.refusal) this.armRetry();
  }

  /**
   * (Re)build the watcher on a resolved context. Everything that can fail runs first: a throw leaves the
   * previous watcher and state as they were.
   *
   * @decision e96aebf2 — never close the old watcher before the new start has succeeded.
   */
  private async arm(ctx: VaultRepoContext): Promise<void> {
    const { commitPath, externallyManaged, refusal } = ctx;
    const { git, timeoutMs } = boundedVaultGit(commitPath, this.gitDeps);
    if (!externallyManaged && !refusal) {
      // git-init a bare vault folder that has no repo (resolveVaultRepoContext leaves commitPath as the
      // vault folder in that case). A real repo (own root / plain-repo root) already exists — no-op.
      // Bounded (card 509716cc): this is the boot-awaited path (startVaultVersioners → index.ts, ahead
      // of sessions.resumeFleetOnBoot) — a hung checkIsRepo is abandoned rather than wedging the whole
      // daemon's post-restart fleet resume. Only an affirmative "no repository" leads to `git init`.
      const probe = boundedVaultGit(commitPath, this.gitDeps, messageClassifiedProbeEnv()).git;
      let isRepo: boolean | undefined;
      try { isRepo = await withTimeout(probe.checkIsRepo(), timeoutMs, "git check-is-repo (vault start)"); }
      catch (e) { isRepo = isNotAGitRepositoryError(e) ? false : undefined; }
      if (isRepo === false) await withTimeout(git.init(), timeoutMs, "git init (vault start)");
    }
    const safeNames = await safeToExcludeNames(commitPath, git, timeoutMs);
    const matcher = buildIgnoredMatcher(commitPath, safeNames);
    if (this.stopped) return; // stop() ran while git was answering
    const previous = this.watcher;
    this.commitPath = commitPath;
    this.externallyManaged = externallyManaged;
    this.refusal = refusal;
    this.git = git;
    this.matcher = matcher;
    this.ready = false;
    this.preReadyError = undefined;
    if (!externallyManaged && !refusal) claimRoot(commitPath, this);
    this.watcher = chokidar.watch(commitPath, {
      ignoreInitial: true,
      ignored: matcher,
      // sessions/liveness.ts:36-43 records a chokidar EPERM taking the whole daemon down on 2026-06-16 —
      // its fix was "never rethrow, swallow and continue"; ignorePermissionErrors:true goes one step
      // earlier and stops chokidar from even EMITTING "error" for the common EPERM/EACCES transient-race
      // class in the first place (e.g. a short-lived temp dir vanishing mid-stat), rather than relying
      // solely on the "error" listener below to catch it after the fact. Also makes chokidar's own
      // _hasReadPermissions() return true unconditionally (chokidar 4.0.3 index.js:674-676), so the
      // watcher now ATTEMPTS entries it previously skipped on permission grounds — a small INCREASE in
      // watched-entry count, the opposite direction from this file's exclusion logic; verified this can
      // only ever push the count UP, never down, so it cannot mask the zero-entries tripwire below.
      ignorePermissionErrors: true,
    });
    // Resolves ONLY on "ready" — deliberately does NOT reject on "error". Matching liveness.ts's
    // established doctrine: a chokidar error is swallow-and-log, never rethrown. An earlier version of
    // this rejected readyPromise on ANY pre-ready error, which is unsafe in exactly the way that doctrine
    // exists to prevent — a single transient, often-recoverable error (chokidar frequently still reaches
    // "ready" afterward) would otherwise turn into an unhandled-rejection risk for any caller (a test, or
    // a future consumer) that awaits whenReady() without its own try/catch.
    this.readyPromise = new Promise((resolve) => { this.watcher!.once("ready", () => { this.ready = true; resolve(); }); });
    this.watcher.on("all", () => this.schedule());
    this.watcher.on("ready", () => this.warnIfLarge());
    this.watcher.on("error", (err) => {
      const e = err as Error;
      if (!this.ready) this.preReadyError = e;
      console.warn(`[vault-versioner] ${this.commitPath} watcher error (ignored, watcher continues): ${e?.message ?? err}`);
    });
    await previous?.close();
  }

  /**
   * Resolves once the watcher's initial filesystem scan completes (chokidar's own "ready" event). A no-op
   * (resolves immediately) if `start()` hasn't been called. Exposed for callers/tests that need to anchor
   * on this OBSERVABLE event rather than a fixed wait.
   *
   * @decision 86b41129 — never make this rejection depend on the shared `readyPromise` (it never rejects
   *  — swallow-and-log, per `sessions/liveness.ts`); own a bounded timeout and NAME why a pre-ready
   *  failure happened, rather than leaving it indistinguishable from "still scanning".
   *
   *   1. A watcher error already seen before `ready` fired (checked at call time) rejects immediately,
   *      naming that error.
   *   2. A watcher error that arrives WHILE this call is waiting rejects immediately, same message shape —
   *      by construction this means a rejection is NEVER anonymous: any pre-ready error is always caught
   *      by (1) or (2) before {@link whenReadyTimeoutMs} could ever elapse with one outstanding.
   *   3. Neither `ready` nor an error ever arrives (e.g. `ignorePermissionErrors:true` fully swallows the
   *      failure with no "error" event at all, or the scan is simply still running) — this rejects once
   *      {@link whenReadyTimeoutMs} elapses, naming the bound that was exceeded. Either way this is a real
   *      `Error` a caller can inspect, never `undefined`/an anonymous test-harness timeout.
   */
  async whenReady(): Promise<void> {
    if (!this.readyPromise || this.ready) return;
    if (this.preReadyError) {
      throw new Error(`vault watcher for ${this.commitPath} failed before becoming ready: ${this.preReadyError.message}`);
    }
    const readyPromise = this.readyPromise;
    const watcher = this.watcher;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        watcher?.off("error", onError);
      };
      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`vault watcher for ${this.commitPath} failed before becoming ready: ${(err as Error)?.message ?? err}`));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`vault watcher for ${this.commitPath} did not become ready within ${this.whenReadyTimeoutMs}ms`));
      }, this.whenReadyTimeoutMs);
      watcher?.once("error", onError);
      readyPromise.then(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      });
    });
  }

  /**
   * Total tracked entries (files + dirs) the live watcher holds an OS handle for — the SAME method card
   * a0c62330 used to measure this (`watcher.getWatched()`, summed): confirmed there to be ~1:1 with both
   * `process.getActiveResourcesInfo()`'s `FSEventWrap` count and the OS handle count. `undefined` before
   * `start()` resolves (or once `stop()` has closed the watcher) — never a stale/wrong number.
   */
  get watchedEntryCount(): number | undefined {
    if (!this.watcher) return undefined;
    return Object.values(this.watcher.getWatched()).reduce((sum, names) => sum + names.length, 0);
  }

  /** Test/diagnostic-only: the raw chokidar `getWatched()` snapshot (dir path → tracked child basenames),
   *  for a caller that needs to assert precisely WHICH entries are (or are not) tracked, not just the
   *  aggregate count. `undefined` before `start()`/after `stop()`. */
  get watchedSnapshot(): Record<string, string[]> | undefined {
    return this.watcher?.getWatched();
  }

  /**
   * @decision 39ceb732 — this is Lever 4: never change what gets watched or committed to control the
   *  handle cost, only log once when the initial scan completes if the entry count is unusually large —
   *  making the uncapped-handle cost visible instead of silent.
   * @decision 687d2a47 — never treat this zero-entry warning's silence as proof the watcher is healthy —
   *  an OVER-BROAD matcher (excludes every top-level name) silences it too, because {@link
   *  hasUnexcludedTopLevelEntry} reuses that same matcher; it is not a backstop against that failure class.
   */
  private warnIfLarge(): void {
    try {
      const count = this.watchedEntryCount;
      if (count === 0) {
        if (this.hasUnexcludedTopLevelEntry()) {
          console.warn(
            `[vault-versioner] ${this.commitPath} is watching ZERO entries despite having real, ` +
            `non-excluded top-level content — this is almost certainly a dead watcher, not an empty vault. ` +
            `Auto-commit for this vault is effectively disabled until this is investigated.`,
          );
        }
      } else if (count !== undefined && count > this.watchWarnThreshold) {
        console.warn(
          `[vault-versioner] ${this.commitPath} is watching ${count} entries (> ${this.watchWarnThreshold}) — ` +
          `chokidar opens one OS file handle per entry with no cap, so this is a real, uncapped memory/handle ` +
          `cost that scales with vault size. A subfolder this repo's own .gitignore already excludes is also ` +
          `excluded from being watched automatically — see this file's gitignoredTopLevelNames/` +
          `safeToExcludeNames for exactly what qualifies (git-TRACKED content under a gitignored name is ` +
          `deliberately still watched, so this never silently stops version history for real content).`,
        );
      }
    } catch { /* best-effort — never let a diagnostic log break watcher startup */ }
  }

  /** Whether `commitPath`'s own top-level directory listing has at least one entry `this.matcher` does NOT
   *  exclude — used only to discriminate "legitimately empty vault" from "dead watcher" in {@link
   *  warnIfLarge}'s zero-entry branch. An unreadable directory (edge case, shouldn't happen once `start()`
   *  has already succeeded) reads as "nothing to warn about" — fail toward silence, not a spurious alarm. */
  private hasUnexcludedTopLevelEntry(): boolean {
    if (!this.matcher) return false;
    try {
      return fs.readdirSync(this.commitPath).some((name) => !this.matcher!(path.join(this.commitPath, name)));
    } catch {
      return false;
    }
  }

  private schedule(): void {
    if (this.externallyManaged) return;
    this.setTimer(this.debounceMs);
  }

  private setTimer(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    // @decision e96aebf2 — nothing may reject out of a timer: an unhandled rejection exits the daemon.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.commit().catch((e) => console.warn(`[vault-versioner] ${this.vaultPath} auto-commit tick failed: ${(e as Error)?.message ?? e}`));
    }, ms);
  }

  /** Try again later after a refusal, with no file change needed. */
  private armRetry(): void {
    // A pending debounce (a file event) is sooner than any retry: leave it.
    if (this.watcher && !this.stopped && !this.timer) this.setTimer(Math.min(this.debounceMs * UNCHECKED_RETRY_DEBOUNCES, 2_000_000_000));
  }

  /**
   * A versioner refused at start(): resolve again, and once repaired restart on the real root (no daemon
   * restart). `true`: restarted here, go on and commit.
   */
  private async recover(): Promise<boolean> {
    const note = (r: VaultGitRefusal | null): void => noteVaultGitRefusal(this.vaultPath, r, "auto_commit", this.lockAlert?.projectId);
    const ctx = await resolveVaultRepoContext(this.vaultPath, this.gitDeps);
    if (this.stopped || !this.watcher) return false;
    if (ctx.refusal) {
      this.refusal = ctx.refusal;
      note(ctx.refusal);
      this.armRetry();
      return false;
    }
    // Sibling vaults refused under one damaged root must not each come back as a watcher of it.
    if (!ctx.externallyManaged && !claimRoot(ctx.commitPath, this)) {
      note(null);
      await this.retire();
      this.commitPath = ctx.commitPath;
      return false;
    }
    const bar = vaultWatchBar(this.vaultPath, ctx);
    if (bar) {
      note(null);
      if (bar.why === "code-repo") refuseCodeRepoCollision(this.vaultPath, ctx.commitPath, bar.collision, "commit_vault", this.lockAlert?.projectId);
      if (bar.why === "ancestor") refuseUnrecognizedAncestorRoot(this.vaultPath, ctx.commitPath, "auto_commit", this.lockAlert?.projectId);
      await this.retire();
      return false;
    }
    try {
      await this.arm(ctx);
    } catch (e) {
      releaseRoot(this);
      note(uncheckedVaultGit(this.vaultPath, `the watcher could not be restarted: ${(e as Error)?.message ?? e}`));
      this.armRetry();
      return false;
    }
    note(null);
    return !this.stopped && !this.externallyManaged;
  }

  /** Stop for good: this vault gets no watcher of its own. */
  private async retire(): Promise<void> {
    await this.stop();
    this.retired = true;
  }

  private async commit(): Promise<void> {
    // An agent doing sanctioned git surgery holds an advisory pause lease — sit this tick out rather than
    // race its staged changes (card 614dfbef). A write that landed WHILE the lease was held already fired
    // its own fs event, so nothing else will nudge us again on its behalf — re-arm schedule() ourselves
    // (card 60d706f4) so a later tick retries once the lease lifts. schedule() always clears any existing
    // timer first, so this never piles up more than the one timer it already holds; the lease's own TTL
    // is bounded (MAX_VAULT_PAUSE_MS), so even a repeatedly-re-taken lease only extends how long this
    // retries, never how tight. Skip the re-arm once stopped (watcher cleared by stop()).
    if (isVaultAutoCommitPaused(this.commitPath)) {
      if (this.watcher) this.schedule();
      return;
    }
    if (this.refusal && !(await this.recover())) return;
    // @decision f098fbd9 — live per tick (never cached): a list edit applies to the next commit.
    if (isUnrecognizedAncestorRoot(this.vaultPath, this.commitPath)) {
      refuseUnrecognizedAncestorRoot(this.vaultPath, this.commitPath, "auto_commit", this.lockAlert?.projectId);
      return;
    }
    // Route through the shared commit path (at the resolved repo root) so UI writes and auto-commits
    // stay consistent. commitVault re-confirms root === commitPath, so it commits (not backs off) here.
    // `lockAlert` is threaded through so a merge-eligible vault's canonical-index-lock refusal can file
    // its owner-visible alert immediately, from inside commitVault itself (see that catch's own comment).
    let refused = false;
    try {
      const result = await commitVault(this.commitPath, `loom: auto-commit ${new Date().toISOString()}`, { lockAlert: this.lockAlert, noteAs: this.vaultPath });
      refused = result.blockedReason === "untrusted-git";
    } catch (err) {
      // Card 227d9f0b — a stale .git/index.lock surfaces as an ordinary commitVault throw here; detect
      // + (at most once per lock instance) file the owner-visible alert before swallowing it as before.
      maybeAlertStaleVaultLock(this.commitPath, this.lockAlert ?? {}, err);
    }
    if (refused || uncheckedStreaks.has(canonicalSharedRootKey(this.vaultPath))) this.armRetry();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    releaseRoot(this);
    await this.watcher?.close();
    // Clear the reference (not just close()) so watchedEntryCount/watchedSnapshot's documented
    // "undefined after stop()" is actually true — chokidar's close() doesn't null out getWatched()'s
    // result, it empties it, so leaving `this.watcher` set would make those getters silently return
    // 0/{} instead, indistinguishable from "watching zero entries" rather than "not watching at all".
    this.watcher = undefined;
    if (this.timer) clearTimeout(this.timer);
  }

  /**
   * SYNCHRONOUS final flush for graceful shutdown. `gracefulShutdown` (index.ts) is synchronous and
   * ends in `process.exit(0)` immediately, so the async, debounced `commit()` above would NOT complete
   * before exit — an edit made inside the 5s debounce window would be silently dropped. This stages and
   * commits any pending on-disk changes (at the resolved repo root `commitPath`) with `execSync` so the
   * commit lands BEFORE the process exits. Honors the cached `externallyManaged` backoff (skip — an
   * Obsidian-Git-managed repo owns its own history) and is a no-op when nothing is staged. Best-effort:
   * never throws. Returns true iff it committed. Mirrors the shared `commitVault` semantics, but
   * synchronous by necessity. Also honors the advisory pause lease (card 614dfbef) — a shutdown mid
   * sanctioned git surgery must not force a commit the lease was meant to prevent.
   *
   * @decision 816f0056 — never assert whether a timed-out `git commit`'s object lands — it's a genuine
   *  race; this only bounds how long flushSync waits, never what git does afterward. Never interpolate
   *  FALLBACK_GIT_IDENTITY into a shell-string execSync call — use execFileSync with real args instead.
   */
  /**
   * A vault refused earlier, judged again now: it may have been repaired with no edit since. `false`: still
   * refused, or not this versioner's to commit.
   */
  private rejudgeForFlush(stored: VaultGitRefusal, dead: Set<string>): boolean {
    const note = (r: VaultGitRefusal | null): void => noteVaultGitRefusal(this.vaultPath, r, "flush_sync", this.lockAlert?.projectId);
    const ctx = judgeNow(contextSteps(this.vaultPath, this.gitDeps, true, dead));
    if (ctx.refusal) {
      note(ctx.refusal);
      // @decision e96aebf2 — a vault that only could not be checked, then and now, still gets its shutdown
      // commit: GIT_DIR is pinned below and the `.git` pointer is judged there.
      return stored.kind === "unchecked" && ctx.refusal.kind === "unchecked";
    }
    note(null);
    if (vaultWatchBar(this.vaultPath, ctx, dead) || (!ctx.externallyManaged && !claimRoot(ctx.commitPath, this))) return false;
    this.commitPath = ctx.commitPath;
    this.refusal = undefined;
    // A repair that left no repository at all: the same init start() would have run.
    if (!fs.existsSync(path.join(ctx.commitPath, ".git"))) {
      (this.gitDeps.flushExecFileSyncImpl ?? execFileSync)(
        resolveGitBinaryForSpawn(), [...VAULT_GIT_SAFETY_ARGS, "init"], { cwd: ctx.commitPath, stdio: "pipe", timeout: ASK_NOW_TIMEOUT_MS, env: messageClassifiedProbeEnv() },
      );
    }
    return true;
  }

  /** Whose `.git` this is, whether a registered repo owns it, and what its config asks for. `null`: refused
   *  or not checkable, noted. */
  private judgeForFlush(dead: Set<string>) {
    const dot = judgeNow(dotGitSteps(this.commitPath));
    if (dot.kind === "unchecked" || dot.kind === "foreign") {
      noteVaultGitRefusal(this.vaultPath, dot.kind === "foreign" ? foreignVaultGit(dot.why) : uncheckedVaultGit(this.vaultPath, dot.why), "flush_sync", this.lockAlert?.projectId);
      return null;
    }
    // @decision a09b81a0 — re-check live on every flush (never cache): a project rebound onto this
    // commitPath AFTER start() must still be caught at shutdown, not just at boot.
    const collision = checkCodeRepoCollision(this.commitPath, dead);
    if (collision) {
      refuseCodeRepoCollision(collision.unchecked ? this.vaultPath : this.commitPath, this.commitPath, collision, "flush_sync");
      return null;
    }
    const config = judgeNow(repoConfigSteps(this.commitPath, this.gitDeps));
    if (config.refusal) {
      noteVaultGitRefusal(this.vaultPath, config.refusal, "flush_sync", this.lockAlert?.projectId);
      return null;
    }
    return { dot, promisor: config.promisor, safetyArgs: [...VAULT_GIT_SAFETY_ARGS, ...config.hookOff.flatMap((c) => ["-c", c])] };
  }

  flushSync(): boolean {
    if (this.externallyManaged || this.retired) return false;
    const dead = new Set<string>();
    try {
      if (this.refusal && !this.rejudgeForFlush(this.refusal, dead)) return false;
    } catch (e) {
      console.warn(`[vault-versioner] ${this.vaultPath} skipping shutdown flush — could not judge the vault again: ${(e as Error)?.message ?? e}`);
      return false;
    }
    const judged = this.judgeForFlush(dead);
    if (!judged || isVaultAutoCommitPaused(this.commitPath)) return false;
    const { dot, safetyArgs } = judged;
    // @decision f098fbd9 — flushSync runs raw `git add -A` at commitPath, so it needs its own ancestor check.
    if (isUnrecognizedAncestorRoot(this.vaultPath, this.commitPath)) {
      refuseUnrecognizedAncestorRoot(this.vaultPath, this.commitPath, "flush_sync", this.lockAlert?.projectId);
      return false;
    }
    // @decision 8d49c36c — `this.commitPath` is already the resolved governing root (set in `start()`);
    // one check suffices here (unlike commitVault's add/commit split) since this is one synchronous burst.
    const quarantineCheck = assertRepoNotQuarantined(this.commitPath);
    if (!quarantineCheck.ok) {
      console.warn(`[vault-versioner] ${this.commitPath} skipping shutdown flush — ${quarantineCheck.reason}`);
      return false;
    }
    // @decision a09b81a0 — round 3: deliberately NOT wrapped in withCanonicalIndexLock, unlike commitVault's
    // own add+commit sequence — see below for why.
    //
    // That lock is async; this method is synchronous by necessity (shutdown, execSync — see this method's
    // own doc) and cannot await it without reopening the exact process-exits-before-the-async-commit-
    // finishes gap flushSync exists to close. A merge landing on the SAME repo in the narrow shutdown
    // window this runs in is a known, accepted residual risk — same judgment as d671f1b8's own documented
    // lock-contention trade-off for this method.
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    // Tracks the call currently in flight so the `catch` below can name WHICH op timed out and at what
    // bound (card 816f0056 review round 2, finding 5) — `execSync`'s own timeout error just names the
    // shell (`spawnSync ... cmd.exe ETIMEDOUT`), not the git command or the ceiling that fired.
    let currentOp: { label: string; timeoutMs: number } | undefined;
    let promisor = false;
    try {
      // @decision ffe98495 — pin GIT_DIR/GIT_WORK_TREE here too: `this.commitPath` is already the
      // CONFIRMED governing root (resolved once, at `start()`), so — unlike `commitVault`'s own discovery
      // step — there is no "might still be a subfolder" case left to preserve upward search for.
      const env = withoutNetwork(readOnlyGitEnv(process.env, {
        GIT_TERMINAL_PROMPT: "0",
        GIT_DIR: path.join(this.commitPath, ".git"), GIT_WORK_TREE: this.commitPath,
      }));
      // Built via localReadGitEnv (the same helper boundedVaultGitAtConfirmedRoot uses for its own
      // pinned env), not a raw {...process.env} spread, so this path strips the same ambient
      // transport-env family instead of carrying an independent copy (card 306dd105 NITPICK-2).
      const cheapTimeoutMs = this.gitDeps.timeoutMs ?? VAULT_GIT_OP_TIMEOUT_MS;
      // flushAddTimeoutMs/flushCommitTimeoutMs (test-only, see VaultGitDeps) each fall back to the shared
      // `timeoutMs` override, then to the real production default — see VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS.
      const addTimeoutMs = this.gitDeps.flushAddTimeoutMs ?? this.gitDeps.timeoutMs ?? VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS;
      const commitTimeoutMs = this.gitDeps.flushCommitTimeoutMs ?? this.gitDeps.timeoutMs ?? VAULT_FLUSH_WORKING_TREE_TIMEOUT_MS;
      const cheapOpts = { cwd: this.commitPath, stdio: "pipe" as const, timeout: cheapTimeoutMs, env, maxBuffer: VAULT_FLUSH_MAX_BUFFER_BYTES };
      const addOpts = { cwd: this.commitPath, stdio: "pipe" as const, timeout: addTimeoutMs, env, maxBuffer: VAULT_FLUSH_MAX_BUFFER_BYTES };
      const commitOpts = { cwd: this.commitPath, stdio: "pipe" as const, timeout: commitTimeoutMs, env, maxBuffer: VAULT_FLUSH_MAX_BUFFER_BYTES };
      // Test-only override (see VaultGitDeps.flushExecFileSyncImpl's own doc) — real callers never set
      // this, so production always calls the real execFileSync.
      const runGit = this.gitDeps.flushExecFileSyncImpl ?? execFileSync;
      // @decision 5b50eede (round 4, card `b5416a46`) — resolved via the shared chokepoint, never a
      // literal "git", so this raw execFileSync path gets the same win32 absolute-binary resolution
      // every simple-git-based call already gets through boundedSimpleGit.
      const gitBin = resolveGitBinaryForSpawn();

      if (dot.kind === "ok" && dot.indirect) {
        currentOp = { label: "git rev-parse --git-common-dir", timeoutMs: cheapTimeoutMs };
        const common = runGit(gitBin, [...VAULT_GIT_SAFETY_ARGS, "rev-parse", "--path-format=absolute", "--git-common-dir"], { ...cheapOpts, timeout: this.gitDeps.timeoutMs ?? ASK_NOW_TIMEOUT_MS })
          .toString().replace(/[\r\n]+$/, "").split(/\r?\n/).pop()!;
        if (!samePathOnDisk(common, dot.commonDir)) {
          console.warn(`[vault-versioner] ${this.commitPath} skipping shutdown flush — git takes its data from ${inertText(common)}, the disk says ${inertText(dot.commonDir)}`);
          return false;
        }
      }

      // @decision ffe98495 — never move `add`/`status` back to shell-string `execSync`: `VAULT_GIT_SAFETY_ARGS`
      //  interpolates a real path into these calls, so they need the same execFileSync argument-safety
      //  `commit`'s own doc below already claims for itself.
      currentOp = { label: "git add -A", timeoutMs: addTimeoutMs };
      promisor = judged.promisor;
      const ask = (args: string[]): string => runGit(gitBin, [...safetyArgs, ...args], cheapOpts).toString();
      const { links } = gitlinks(ask(NESTED_LIST_ARGS));
      const skip = links.length === 0 ? [] : unmovedRepos(this.commitPath, links, ask(CHANGED_ARGS));
      currentOp = { label: "git add -A", timeoutMs: addTimeoutMs };
      if (skip.length === 0) runGit(gitBin, [...safetyArgs, "add", "-A"], addOpts);
      else {
        const around = stageArgsAround(skip, ["add", "-A"]);
        try { runGit(gitBin, [...safetyArgs, ...around.args], addOpts); } finally { around.dispose(); }
      }
      currentOp = { label: "git status --porcelain", timeoutMs: cheapTimeoutMs };
      const staged = runGit(gitBin, [...safetyArgs, "status", "--porcelain", NESTED_STATUS_FLAG], cheapOpts).toString().trim();
      if (!staged) return false; // nothing to commit — no-op
      const message = `loom: auto-commit ${new Date().toISOString()} (shutdown flush)`;
      // @decision e96aebf2 — judged again after a long `add`: the `.git` or its owner can have changed.
      if (gitDataElsewhere(this.commitPath)) dead.clear();
      const again = this.judgeForFlush(dead);
      if (!again) return false;
      currentOp = { label: "git commit", timeoutMs: commitTimeoutMs };
      // execFileSync, not execSync (card 816f0056 review round 3): every arg here (the commit message,
      // VAULT_GIT_SAFETY_ARGS) is passed as a real array element, with no shell parsing at all — genuinely
      // argument-safe rather than safe-by-coincidence. (Card 7b59e981: the identity fallback no longer
      // rides in argv at all — it's an env override on `identityCommitOpts` below, so the shell-metachar
      // concern this comment used to describe for `FALLBACK_GIT_IDENTITY` no longer applies to it.)
      // @decision ffe98495 — `--no-verify` PLUS the hooksPath/fsmonitor overrides on every branch here.
      // @decision 2267e8fa (card 7b59e981) — PER-ROLE env overrides, merged into commitOpts.env (never spliced into argv).
      const identityEnv = resolveGitIdentityFallbackArgsSync(cheapOpts, runGit);
      const identityCommitOpts = Object.keys(identityEnv).length > 0 ? { ...commitOpts, env: { ...commitOpts.env, ...identityEnv } } : commitOpts;
      // Same rule as `commitVault`: never `commit` with nothing to commit.
      const headBefore = ask(HEAD_ARGS).trim();
      if (ask(UNMERGED_ARGS) !== "") return false;
      if (ask(MERGE_HEAD_ARGS).trim() === "" && ask(stagedArgs(headBefore)) === "") return false;
      runGit(gitBin, [...again.safetyArgs, "commit", "--no-verify", "--allow-empty", "-m", message], identityCommitOpts);
      return ask(HEAD_ARGS).trim() !== headBefore;
    } catch (err) {
      if (promisor && isMissingObjectError(err)) noteVaultGitRefusal(this.vaultPath, missingObjectRefusal(this.commitPath), "flush_sync", this.lockAlert?.projectId);
      // best-effort — a missing identity / no-repo / plain git error, OR a bound timeout (execSync
      // throws on timeout expiry, see the doc above) — must never block exit. Card 816f0056 follow-up:
      // this used to be silent, indistinguishable from the benign early-return no-ops above (paused /
      // externally-managed / nothing staged) — but a bound timeout on the WORKING-TREE-SCALE calls can
      // now drop a real, still-in-progress commit here, which is the one cause that represents actual
      // user data not reaching git. One warn line, no restructuring, still never throws.
      const timeoutHit = (err as NodeJS.ErrnoException)?.code === "ETIMEDOUT" && currentOp;
      const detail = timeoutHit
        ? `the "${currentOp!.label}" call exceeded its ~${currentOp!.timeoutMs}ms bound (hung git child? — see this method's own doc for exactly what survives the kill and what doesn't)`
        : ((err as Error)?.message ?? String(err));
      console.warn(`[vault-versioner] ${this.commitPath} shutdown flush FAILED — a pending commit may have been dropped: ${detail}`);
      // Card 227d9f0b — the orphan this timeout abandoned may be exactly what's holding the lock; detect
      // + (at most once per lock instance) file the owner-visible alert.
      maybeAlertStaleVaultLock(this.commitPath, this.lockAlert ?? {}, err);
      return false;
    }
  }
}

/** The running versioner per governing root, so a repair cannot put a second watcher on one. */
const rootOwners = new Map<string, VaultVersioner>();

/** `false` when another versioner already watches `root`. */
function claimRoot(root: string, versioner: VaultVersioner): boolean {
  const key = canonicalSharedRootKey(root);
  const owner = rootOwners.get(key);
  if (owner && owner !== versioner) return false;
  rootOwners.set(key, versioner);
  return true;
}

function releaseRoot(versioner: VaultVersioner): void {
  for (const [key, owner] of rootOwners) if (owner === versioner) rootOwners.delete(key);
}

const PUSH_OUTCOME_FILENAME = "loom-push-outcome.json";
/** Written into every record. The text of a record without it was not composed by a Loom that masks it. */
const PUSH_OUTCOME_VERSION = 1;
const PUSH_OUTCOME_MAX_BYTES = 1024 * 1024;
const PUSH_ERROR_CAP = 600;
/** What `toISOString` writes. */
const PUSH_OUTCOME_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const UNKNOWN_TIME = "unknown time";

/** Outcome-record path for a repo root — inside `.git/`, same storage convention as the pause lease
 *  above (chokidar-ignored, never git-tracked). Generic over ANY repo `GitWriter` writes to, not just a
 *  vault's governing root — see `recordGitPushOutcome`'s doc for why. */
function pushOutcomePath(repoPath: string): string {
  return path.join(repoPath, ".git", PUSH_OUTCOME_FILENAME);
}

/**
 * Durably record the outcome of an ACTUAL push attempt against `repoPath` (card 614dfbef, origin finding
 * 4ae8a3c9 — "today only an agent doing forensics finds out the remote is rejecting"). The versioner
 * itself never pushes (see the `VaultVersioner` doc above), so this is called from the ONE real
 * chokepoint that does: `GitWriter.push()` (git/writer.ts), reached from the human REST git-write
 * surface, the Platform MCP, and the companion `git-push` capability alike — a single added call there
 * covers every pusher. `repoPath` may be a vault's governing root OR an ordinary project code repo
 * (`GitWriter` doesn't know which); recording is harmless either way — only `checkVaultPushStatus` below
 * ever reads it back, and only for repo roots it already watches. Survives a daemon restart (a plain file
 * under `.git/`). Always overwrites with the LATEST outcome only (no history) so a subsequent successful
 * push cleanly clears a prior failure. Best-effort: never throws into the pusher's own flow.
 *
 * @decision 9a7fe016 — never open the record's own name for writing: a planted link is written through and a
 * planted pipe blocks the daemon. A new file is written beside it and renamed over the name.
 */
export function recordGitPushOutcome(repoPath: string, outcome: { ok: true } | { ok: false; error: string }): void {
  const p = pushOutcomePath(repoPath);
  // Random, so that nobody can plant it ahead and two daemons do not share it. A crash between the write and the
  // rename leaves this small file in `.git`, and nothing clears it.
  const beside = `${p}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const rec = outcome.ok
      ? { v: PUSH_OUTCOME_VERSION, ok: true, at: new Date().toISOString() }
      : { v: PUSH_OUTCOME_VERSION, ok: false, at: new Date().toISOString(), error: outcome.error };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    writeNewFileExclusiveSync(beside, JSON.stringify(rec));
    fs.renameSync(beside, p);
  } catch (e) {
    // An earlier push's record must not stand as if it were this one's. Only an ordinary file goes: anything else
    // stays for the reader to report.
    let stays = "";
    for (const file of [p, beside]) {
      let ordinary = false;
      try { ordinary = fs.lstatSync(file).isFile(); } catch { /* absent */ }
      try { if (ordinary) fs.unlinkSync(file); } catch {
        // Held by another program (Windows), or a `.git` that cannot be written.
        if (file === p) stays = "; the earlier record could not be removed, so its outcome may still be shown";
      }
    }
    console.warn(`[vault-push] could not record the push outcome for ${repoPath}: ${maskedLine(String((e as Error)?.message ?? e))}${stays}`);
  }
}

/** A recorded failure, or (`unread`) a record that could not be read, so the last push's outcome is not known. */
interface PushFailure { at: string; error: string; unread?: true }

/** What is said of a record that is there and was not read. Never a byte of the file. */
const PUSH_OUTCOME_REFUSED: Record<Exclude<RegularFileRefusal, "absent">, string> = {
  oversize: "record too large, not read",
  link: "record is a link, not read",
  "not-regular": "record is not a regular file, not read",
  swapped: "record changed while it was opened, not read",
  hardlink: "record has a second name, not read",
  unreadable: "record could not be read",
};

/** The most recently recorded push outcome for `repoPath`, iff it was a FAILURE. `null` when the last
 *  recorded outcome was a success, or nothing was ever recorded (fresh install, or every push against this
 *  repo happened outside `GitWriter` — e.g. a manual `git push` at the shell). */
function getGitPushFailure(repoPath: string): PushFailure | null {
  try {
    // @decision 9a7fe016 — never stat and then read it: anyone who writes the repo chooses what stands there, and a
    // pipe or a device would hold the daemon's thread for good.
    const read = readBoundedRegularFileSync(pushOutcomePath(repoPath), PUSH_OUTCOME_MAX_BYTES);
    if (!read.ok) {
      // ENOTDIR: `.git` is a file, so no record can be there.
      return read.reason === "absent" || read.error?.code === "ENOTDIR" ? null : { at: UNKNOWN_TIME, error: PUSH_OUTCOME_REFUSED[read.reason], unread: true };
    }
    const rec = JSON.parse(read.text);
    if (rec && rec.ok === false && typeof rec.error === "string" && typeof rec.at === "string") {
      // @decision 9a7fe016 — the file is not to be trusted, whatever its version says: every field shown is checked.
      const at = PUSH_OUTCOME_TIME.test(rec.at) ? rec.at : UNKNOWN_TIME;
      const error = rec.v === PUSH_OUTCOME_VERSION ? shownLine(rec.error, PUSH_ERROR_CAP)
        : `text withheld: recorded by ${rec.v === undefined ? "an older Loom" : "another Loom version"}`;
      return { at, error };
    }
    return null;
  } catch { return null; }
}

/** One vault's governing repo sitting some number of commits ahead of its configured upstream. */
export interface VaultPushStatus {
  /** The resolved governing repo root (same value as `VaultVersioner.commitRoot`). */
  commitPath: string;
  /** The upstream ref this was measured against, e.g. `origin/main`. */
  upstream: string;
  /** Commits reachable from HEAD but not from `upstream` — i.e. commits the vault has never pushed. */
  ahead: number;
  /** The most recent recorded push FAILURE for this repo (via `GitWriter.push()` → `recordGitPushOutcome`),
   *  present iff the last recorded outcome was a rejection rather than a success. Lets a reader tell
   *  "N ahead, never tried" apart from "N ahead because the remote is actively rejecting". */
  lastFailure?: PushFailure;
}

/**
 * Read-only: how far a vault's governing repo sits ahead of its configured upstream — task f48ee77d's
 * visibility fix (auto-commit is commit-only by design; see the `VaultVersioner` doc above). Returns
 * `null`, cleanly and silently, for a vault repo with NO upstream configured for its current branch —
 * the common case for a fresh local-only vault with no remote at all — so callers can skip it with zero
 * noise instead of reporting a meaningless "ahead of nothing".
 *
 * `@{u}` (`rev-parse --abbrev-ref --symbolic-full-name @{u}`) is git's own answer to "does this branch
 * track a remote, and which one" — it fails fast (non-zero exit) when there is none, which is exactly
 * the skip signal we want. The count itself is the same read-only `rev-list --count <upstream>..HEAD`
 * shape already used (and unit-tested) for worktree branches in `git/worktrees.ts`
 * (`mayRecutOntoMain` / the ahead-checks around lines 434-437, 911-918) — never a fetch, never a write,
 * never a push.
 *
 * @decision 509716cc — this call is UNCONDITIONALLY awaited at boot (index.ts, ~27 lines before
 *  `sessions.resumeFleetOnBoot`) — never let it hang; a timeout must land in the same catch every other
 *  git error here does, returning `null`, never block boot.
 */
export async function checkVaultPushStatus(commitPath: string, deps: VaultGitDeps = {}): Promise<VaultPushStatus | null> {
  try {
    // simpleGit() itself throws synchronously for a non-existent baseDir — construct it INSIDE the try
    // so a stale/bogus commitPath degrades to "nothing to report", same as any other git error here.
    const { git, timeoutMs } = boundedVaultGit(commitPath, deps);
    const upstream = (await withTimeout(git.raw(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]), timeoutMs, "git rev-parse @{u} (vault push status)")).trim();
    if (!upstream) return null;
    const ahead = parseInt((await withTimeout(git.raw(["rev-list", "--count", `${upstream}..HEAD`]), timeoutMs, "git rev-list --count (vault push status)")).trim(), 10);
    if (!Number.isFinite(ahead)) return null; // malformed count — fail safe to "nothing to report"
    const lastFailure = getGitPushFailure(commitPath);
    return lastFailure ? { commitPath, upstream, ahead, lastFailure } : { commitPath, upstream, ahead };
  } catch {
    return null; // no upstream configured (fatal: no upstream for branch), a timeout, or any other git error
  }
}

/**
 * Check every given vault repo root and log ONE line per vault that has unpushed commits OR a recorded
 * push failure — the actual "N commits un-pushed" / "push is being rejected" visibility surface. A vault
 * with no upstream, or with an upstream, nothing ahead, and no recorded failure, is silent (no noise).
 * Returns the flagged statuses so a caller (boot log, the watcher below, or a test) can assert on them
 * without scraping console output.
 */
export async function logVaultPushStatus(commitPaths: string[]): Promise<VaultPushStatus[]> {
  const statuses = await Promise.all(commitPaths.map((p) => checkVaultPushStatus(p)));
  const unpushed = statuses.filter((s): s is VaultPushStatus => s !== null && (s.ahead > 0 || !!s.lastFailure));
  for (const s of unpushed) {
    if (s.lastFailure?.unread) {
      // No push is known to have been rejected, so nothing is said of the remote.
      console.log(
        `[vault-push] ${s.commitPath} the last push's outcome is not known (${s.lastFailure.error}) — ` +
        `${s.ahead} commit(s) unpushed against ${s.upstream}.`,
      );
    } else if (s.lastFailure) {
      console.log(
        `[vault-push] ${s.commitPath} push REJECTED at ${s.lastFailure.at} (${s.lastFailure.error}) — ` +
        `${s.ahead} commit(s) still unpushed against ${s.upstream}. Fix the remote issue and push manually.`,
      );
    } else {
      console.log(
        `[vault-push] ${s.commitPath} is ${s.ahead} commit(s) ahead of ${s.upstream} ` +
        `(auto-commit is local-only by design — push manually when ready)`,
      );
    }
  }
  return unpushed;
}

/** The slice a periodic ticker needs (injectable so a test drives `tick()` directly, no real timers). */
export interface VaultPushStatusWatcherDeps {
  /** Read the CURRENT set of watched vault repo roots at tick time (not captured once at construction). */
  getCommitPaths: () => string[];
  /** Tick cadence override in ms (tests use a short interval; the daemon uses the default). */
  intervalMs?: number;
  /** Card 227d9f0b — optional: when present, each tick ALSO runs a stat-only (no git exec) stale
   *  `.git/index.lock` check (see `detectStaleVaultLock`/`maybeAlertStaleVaultLock`) against every commit
   *  path, so an idle vault with no pending edit still surfaces a stuck lock. Absent by default — every
   *  pre-existing construction (bare `getCommitPaths`) stays byte-identical and this side of `tick()` is
   *  a no-op. */
  db?: Pick<Db, "appendEvent">;
  /** Optional per-path project-id lookup for the stale-lock alert's `detail.projectId` stamp — absent or
   *  returning `undefined` for a path just omits the stamp (see `maybeAlertStaleVaultLock`'s own doc). */
  projectIdForPath?: (commitPath: string) => string | undefined;
}

const DEFAULT_VAULT_PUSH_CHECK_INTERVAL_MS = 30 * 60_000; // 30 minutes — a backlog nudge, not a hot loop

/**
 * Periodic "N vault commits un-pushed" ticker — twin of `DbBackupWatcher` (index.ts), same start/stop
 * shape and best-effort posture. Read-only w.r.t. git (every tick's push-status half only runs
 * `logVaultPushStatus` — git status reads, never a write, never a push); when `deps.db` is set, the SAME
 * tick also runs `maybeAlertStaleVaultLock`'s stat-only check per commit path, which CAN write a small
 * on-disk dedupe marker and a durable orchestration event (card 227d9f0b) — never a git call either way.
 */
export class VaultPushStatusWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private deps: VaultPushStatusWatcherDeps) {}

  /** Run one check (best-effort; never throws). Exposed so a test can drive it directly. */
  async tick(): Promise<VaultPushStatus[]> {
    const commitPaths = this.deps.getCommitPaths();
    if (this.deps.db) {
      // Card 227d9f0b — stat-only (no git exec); per-path, so one bad path can't suppress the rest.
      for (const p of commitPaths) {
        const lockAlert = { db: this.deps.db, projectId: this.deps.projectIdForPath?.(p) };
        try { maybeAlertStaleVaultLock(p, lockAlert); }
        catch { /* best-effort — a bad path must never kill the tick */ }
        // Round 2: pair the alert above with its CLEAR half — a lock alerted on an earlier tick that has
        // since disappeared files vault_index_lock_cleared and drops the marker.
        try { maybeClearStaleVaultLockAlert(p, lockAlert); }
        catch { /* best-effort — a bad path must never kill the tick */ }
      }
    }
    try { return await logVaultPushStatus(commitPaths); }
    catch { return []; } // best-effort — a bad tick must never kill the ticker or the daemon
  }

  start(): void {
    if (this.timer) return;
    const ms = this.deps.intervalMs ?? DEFAULT_VAULT_PUSH_CHECK_INTERVAL_MS;
    this.timer = setInterval(() => { void this.tick(); }, ms);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}

/** Resolve `p` through the filesystem via the OS's NATIVE realpath (`fs.realpathSync.native`) when it
 *  exists, so an ancestor check below can't be fooled by a junction/symlink alias OR an 8.3 short-name
 *  alias (the native call normalizes those; Node's own JS-level `fs.realpathSync` does not — round 2 of
 *  card f9360c84); falls back to a lexical `path.resolve` when `p` doesn't exist yet. */
function realpathNativeOrResolve(p: string): string {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

function normLoomPath(p: string): string {
  const r = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * The pure PATH-RELATION half of {@link isOperationalVaultDir}: is `dir` EQUAL to `LOOM_HOME`, or an
 * ANCESTOR of `LOOM_HOME`/`WORKTREES_DIR` (e.g. the user's home dir itself as a vaultPath or repoPath)?
 * Resolved via `fs.realpathSync.native` so a junction/symlink/8.3-short-name alias can't defeat it.
 *
 * Exported so `git/writer.ts`'s `GitWriter` can refuse a write whose RAW `repoPath`, or whose
 * git-resolved TOPLEVEL, is LOOM_HOME-or-an-ancestor — BEFORE any mutating git call — without pulling in
 * this file's own CONTENT sniff (a top-level `loom.db`/`worktrees/` dir), which would wrongly refuse an
 * ordinary code repo that happens to have its own top-level `worktrees/` folder. Content sniffing stays
 * ONLY in {@link isOperationalVaultDir} (the vault auto-committer's own, broader check), below.
 *
 * @decision f9360c84 (round 2) — ONE source of truth for the path-relation check: both this vault-side
 *  predicate and GitWriter's guard call this SAME function; never re-derive a second ancestor comparison
 *  at either call site.
 */
export function isLoomHomeOrAncestor(dir: string): boolean {
  return loomHomeRelation(dir) === "same";
}

/** {@link isLoomHomeOrAncestor} with the third answer: `unknown` when an identity cannot be read, for a
 *  caller about to write (GitWriter's guard refuses it). */
export function loomHomeRelation(dir: string): Sameness {
  if (normLoomPath(dir) === normLoomPath(LOOM_HOME)) return "same";
  const realDir = normLoomPath(realpathNativeOrResolve(dir));
  let unknown = false;
  for (const home of [LOOM_HOME, WORKTREES_DIR]) {
    const realHome = normLoomPath(realpathNativeOrResolve(home));
    // `dir` is operational if it IS LOOM_HOME/WORKTREES_DIR (realpath form) OR an ANCESTOR of one —
    // i.e. realHome === realDir or realHome sits strictly inside realDir.
    if (realHome === realDir || realHome.startsWith(`${realDir}/`)) return "same";
    const byIdentity = atOrUnderOnDisk(realpathNativeOrResolve(home), dir);
    if (byIdentity === "same") return "same";
    unknown ||= byIdentity === "unknown";
  }
  return unknown ? "unknown" : "different";
}

/**
 * VAULT-SIDE ONLY: is `dir` strictly NESTED INSIDE `WORKTREES_DIR` — the mirror-image relation
 * {@link isLoomHomeOrAncestor} does not cover (ancestor-or-equal only, never a descendant).
 *
 * @decision a018fb5a — never fold this into `isLoomHomeOrAncestor`, shared with GitWriter's own guard
 *  (decision f9360c84) — that predicate has no comparable descendant-of-WORKTREES_DIR use case, and
 *  widening it risks regressing GitWriter's own proven semantics.
 */
function isDescendantOfWorktreesDir(dir: string): boolean {
  const realDir = normLoomPath(realpathNativeOrResolve(dir));
  const realWorktrees = normLoomPath(realpathNativeOrResolve(WORKTREES_DIR));
  return realDir !== realWorktrees && realDir.startsWith(`${realWorktrees}/`);
}

/**
 * An OPERATIONAL/daemon-home directory is NOT a docs vault — it is Loom's own state dir (`LOOM_HOME`:
 * `loom.db` + its -wal/-shm, `backups/`, `worktrees/` with node_modules, `logs/`, `tmp/`). The reserved
 * "Loom Platform" home points its `vaultPath` AT this dir, so `startVaultVersioners` must NEVER watch it:
 * a `git add -A` there would stage the LIVE SQLite DB (churn / bloat / commit-mid-write corruption) and
 * chokidar walking `worktrees/`+node_modules thrashes. We detect it by CONTENT (a `loom.db` file or a
 * `worktrees/` dir present — env-independent, the robust PRIMARY signal) PLUS the shared path-relation
 * check ({@link isLoomHomeOrAncestor}, equality-or-ancestor against `LOOM_HOME`/`WORKTREES_DIR`) PLUS, for
 * this (vault-side-only) predicate, any path strictly NESTED INSIDE `WORKTREES_DIR`
 * ({@link isDescendantOfWorktreesDir} — card a018fb5a).
 *
 * @decision 68cc29db — `dir` being an ANCESTOR of `LOOM_HOME`/`WORKTREES_DIR` (e.g. the user's home dir
 *  itself as `vaultPath`) is ALSO operational — `git add .` there would sweep loom.db/secrets/worktrees
 *  in too.
 */
export function isOperationalVaultDir(dir: string): boolean {
  if (isLoomHomeOrAncestor(dir)) return true; // path-relation half — shared with GitWriter's guard
  if (isDescendantOfWorktreesDir(dir)) return true; // vault-side only — card a018fb5a, see doc above
  if (fs.existsSync(path.join(dir, "loom.db"))) return true; // the live daemon DB lives here
  if (fs.existsSync(path.join(dir, "worktrees"))) return true; // worker worktrees (node_modules churn)
  return false;
}

/**
 * Shared error text for a git write refused because its target resolves to Loom's own operational/
 * daemon-home dir. This used to be checked by a per-caller wrapper (`refuseOperationalRepoPath`) at each
 * of the Platform Lead's and the human REST git-write call sites, against the RAW `repoPath` only — never
 * the toplevel `GitWriter` actually writes to, so a non-git descendant of `LOOM_HOME` slipped through
 * while git itself walked up and wrote into `LOOM_HOME/.git`. The refusal now lives INSIDE `GitWriter`
 * itself (the ONE chokepoint every git-write surface goes through), checking both the raw path and the
 * git-resolved toplevel before any mutating call; exported so that guard (and a test) share one literal.
 *
 * @decision f9360c84 (round 2) — see git/writer.ts's own guard for the real mechanism.
 */
export const OPERATIONAL_HOME_GIT_WRITE_ERROR =
  "refusing this git write: the repo path resolves to Loom's own operational home directory — nothing was written";

/**
 * Boot wiring for the vault auto-committer: start ONE `VaultVersioner` per UNIQUE live project vault.
 * @decision sha:6cb7c925 — never treat this class's own unit tests as proof it is live — VaultVersioner
 *  was fully unit-tested while never wired into the daemon's boot sequence, so vault doc edits accrued NO
 *  git history, silently. Keep boot wiring in its own testable function, not an untested tail of index.ts.
 *
 * - DEDUPE by GOVERNING REPO ROOT (resolved via `resolveVaultRepoContext`), not the raw vaultPath: the
 *   owner's real layout is ONE git repo at the vault root with each project's vaultPath a SUBFOLDER, so N
 *   sibling project-subfolders of the SAME repo must collapse to ONE root watcher (committing the whole
 *   repo once), not one redundant watcher per subfolder. Two projects sharing one exact vaultPath dedupe
 *   the same way (same resolved root).
 * - SKIP an Obsidian-Git-managed repo: a real external auto-committer already owns its history, so we
 *   start NO watcher for it (and thus never commit) — the structural backoff for that layout.
 * - SKIP projects with no vaultPath (an unset string) and archived ones. `listAllProjects()` already
 *   excludes archived (and includes reserved homes, whose vaults agents do edit) — the archivedAt guard
 *   is belt-and-suspenders.
 *
 * Returns the started versioners so the caller can `flushSync()`/`stop()` them on shutdown.
 */
export async function startVaultVersioners(
  db: Db,
  opts?: {
    debounceMs?: number;
    /** RESCAN mode (run after a `sharedVaultRoots` edit): only projects with an OPEN ancestor refusal, skips
     *  roots already in `watched`, files no new refusal, returns only newly started versioners.
     *  @decision daa5d02f — never start a still-unrecognized ancestor; never double-start a watched root. */
    rescan?: { watched: readonly VaultVersioner[] };
  },
): Promise<VaultVersioner[]> {
  const started: VaultVersioner[] = [];
  const rescan = opts?.rescan;
  const seen = new Set<string>();
  if (rescan) for (const w of rescan.watched) seen.add(w.commitRoot.replace(/\\/g, "/"));
  // @decision f098fbd9 — vaults whose LATEST durable ancestor-refusal event is still "refused" (a later
  // "-cleared" event supersedes it); one passing boot files the clear so the owner's item goes away.
  const openAncestorRefusals = new Set<string>();
  try {
    const latest = new Map<string, boolean>();
    for (const e of [...db.listRecentEventsByKinds(["vault_autocommit_refused_code_repo"], 500)].reverse()) {
      const d = (e.detail ?? {}) as { reason?: string; vaultPath?: string };
      if (!d.vaultPath) continue;
      if (d.reason === "unrecognized-ancestor-root") latest.set(canonicalSharedRootKey(d.vaultPath), true);
      else if (d.reason === "unrecognized-ancestor-root-cleared") latest.set(canonicalSharedRootKey(d.vaultPath), false);
    }
    for (const [k, open] of latest) if (open) openAncestorRefusals.add(k);
    for (const e of [...db.listRecentEventsByKinds(["vault_autocommit_refused_code_repo"], 500)].reverse()) {
      const d = (e.detail ?? {}) as { reason?: string; vaultPath?: string };
      if (!d.vaultPath) continue;
      if (d.reason === "untrusted-git-answer") {
        const { rootKey, cause } = d as { rootKey?: string; cause?: string };
        openGitRefusals.set(canonicalSharedRootKey(d.vaultPath), { filedAs: d.vaultPath, rootKey: rootKey ?? canonicalSharedRootKey(d.vaultPath), cause });
      } else if (d.reason === "untrusted-git-answer-cleared") openGitRefusals.delete(canonicalSharedRootKey(d.vaultPath));
    }
  } catch { /* best-effort — a missing clear only leaves a stale owner item */ }
  for (const project of db.listAllProjects()) {
    if (project.archivedAt) continue;
    const vaultPath = project.vaultPath?.trim();
    if (!vaultPath) continue;
    if (rescan && !openAncestorRefusals.has(canonicalSharedRootKey(vaultPath))) continue;
    // A vaultPath that fails `validateVaultPath` (card 78dc99e3: a non-absolute LEGACY row that predates
    // the write-time guard, card 96c4b245; or card b709113e: a win32 drive-less rooted path like "/tmp",
    // which a pre-existing row can carry regardless of what create/rebind rejects today) resolves
    // unpredictably — against whatever the daemon PROCESS's cwd/drive happens to be, unstable across
    // restart mechanisms (tsx watch vs. the supervisor vs. the packaged CLI) — so letting it fall through
    // to `resolveVaultRepoContext`/`git init` produces an opaque, cwd-dependent failure (or worse, a real
    // git-init+commit into an unintended directory). Name the real cause loudly here, once, instead of
    // leaving it to surface as an unexplained "failed to start" below.
    const check = validateVaultPath(vaultPath);
    if (!check.ok) {
      console.warn(`[vault-versioner] project ${project.id} (${project.name}) has an invalid vaultPath ("${vaultPath}"): ${check.error} — skipped here; rebind it via PATCH /api/projects/:id or the web UI.`);
      continue;
    }
    // @decision 35dff468 — never let a network/device-form vaultPath (validateVaultPath deliberately lets
    // it through, per f45821a2) reach resolveVaultRepoContext/git init here; it is never a legitimate
    // configuration — see the decision record for why.
    if (isUnsafeToCanonicalize(vaultPath)) {
      console.warn(`[vault-versioner] project ${project.id} (${project.name}) has a vaultPath ("${vaultPath}") using a network/device form (UNC, a DOS device path, or the NT native namespace prefix) that cannot be safely canonicalized — skipped here; rebind it via PATCH /api/projects/:id or the web UI.`);
      continue;
    }
    // Per-project isolation: resolve+construct+start() can THROW on a bad/inaccessible vaultPath
    // (simpleGit construction or start()'s git calls). Guard each project so ONE bad vaultPath is
    // logged + skipped and the rest still start — best-effort, mirroring the boot-watcher /
    // worktree-provision posture (the boot caller wraps the WHOLE call, so an unguarded throw here
    // would poison every subsequent project).
    try {
      // Resolve to the governing repo root FIRST so the dedupe key + the back-off decision both key off
      // the root, collapsing sibling project-subfolders of one repo to a single watcher.
      const ctx = await resolveVaultRepoContext(vaultPath);
      // SKIP operational/daemon-home vaults (a reserved/.loom-rooted home is NOT a docs vault) — checked
      // against both the raw vault dir and the resolved governing repo root. BEFORE constructing/starting.
      const bar = vaultWatchBar(vaultPath, ctx);
      if (bar?.why === "operational") {
        console.warn(`[vault-versioner] project ${project.id} vault (${vaultPath}) is an operational/daemon-home dir (loom.db/worktrees/LOOM_HOME) — skipping; not a docs vault.`);
        continue;
      }
      // @decision a09b81a0 — never let the sibling-dedupe `seen` set below short-circuit this check; run
      // it per-project so two projects colliding on the SAME commitPath are each warned independently.
      if (bar?.why === "code-repo") {
        refuseCodeRepoCollision(vaultPath, ctx.commitPath, bar.collision, "boot", project.id);
        continue;
      }
      // @decision f098fbd9 — after the externallyManaged back-off (never refuse what Obsidian-Git owns); per
      // project, before the sibling dedupe. A root that is ANOTHER live project's own vault already has its
      // own watcher committing it, so no event there (it is just not ours to start).
      if (bar?.why === "ancestor") {
        const rootKey = canonicalSharedRootKey(ctx.commitPath);
        const rootIsAnotherVault = db.listAllProjects().some((o) => o.id !== project.id && !o.archivedAt && !!o.vaultPath?.trim() && canonicalSharedRootKey(o.vaultPath.trim()) === rootKey);
        if (!rootIsAnotherVault && !rescan) refuseUnrecognizedAncestorRoot(vaultPath, ctx.commitPath, "boot", project.id);
        continue;
      }
      // Before the sibling dedupe: a refused vault gets its own event and its own (blocked) versioner.
      noteVaultGitRefusal(vaultPath, ctx.refusal ?? null, "boot", project.id);
      // The clear is filed only once the vault is really covered (started below, or already watched), so a
      // throwing start() never clears the owner's alert. It also re-arms the refusal dedupe for this vault.
      const fileClear = (): void => {
        if (ctx.refusal || ctx.externallyManaged || !openAncestorRefusals.has(canonicalSharedRootKey(vaultPath))) return;
        openAncestorRefusals.delete(canonicalSharedRootKey(vaultPath));
        forgetAncestorRootRefusals(vaultPath);
        try { codeRepoGuard?.recordEvent({ projectId: project.id, reason: "unrecognized-ancestor-root-cleared", vaultPath, commitPath: ctx.commitPath, source: "boot" }); } catch { /* best-effort audit */ }
      };
      const key = ctx.commitPath.replace(/\\/g, "/");
      if (seen.has(key)) { fileClear(); continue; } // already watching this repo root
      seen.add(key);
      if (ctx.externallyManaged) continue; // Obsidian-Git owns this history — no loom watcher/commit
      // Card 227d9f0b — threads db + the owning project's id through so a stale-lock alert this instance
      // files (commit()/flushSync()) carries detail.projectId; appended positionally at the tail, see
      // the constructor's own doc for why the three intermediate args stay explicit `undefined`.
      const versioner = new VaultVersioner(vaultPath, opts?.debounceMs, undefined, undefined, undefined, { db, projectId: project.id });
      await versioner.start(ctx);
      started.push(versioner);
      fileClear();
    } catch (err) {
      console.warn(`[vault-versioner] project ${project.id} vault (${vaultPath}) failed to start (${(err as Error).message}); skipping — other projects' versioners still start.`);
    }
  }
  return started;
}
