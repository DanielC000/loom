import type { SimpleGit } from "simple-git";
import { GitUnansweredError, askOnceMore, unansweredOnSilence,withTimeout,canonicalGit, killableCanonicalRaw, treeDeathUnconfirmed, describeGitFailure, canonicalFailureMessage, resolveGitIdentityFallbackArgs, unpinnedProbeFactoryFromLegacy, detectShallowCanonicalRepo, defaultTrustedMainRoot, quoteUntrustedText } from "./bounded.js";
import { assertRepoNotQuarantined, enterMergeQuarantine, clearMergeQuarantineByToken, unconfirmedKillReason } from "./merge-quarantine.js";
import { withCanonicalIndexLock, RepoQuarantinedError, CanonicalIndexLockPresentError } from "./repo-lock.js";
import { lookUpLandedSquash,canonicalOpenOperation, stagedCanonicalDirtRefusalMessage, shownWithoutGitAdvice,mergeTreeVerdict, changedPathSetDigest,parseLoomTrailerBlock, checkCutBaseAncestry, resolveBranchTipChecked, computeWorktreeGateStamp, gateStampsDiffer, formatGateDirtyEntries, type GateDirtyEntries,verifyCommitParentAndTree, verifyLoomTrailersExactAndReadable, matchReservedLoomTrailerLine, stripReservedLoomTrailerLines, predictGitCleanupWhitespace, type MergeEmptyKind, type WorktreeGateStamp, type GoneBranchLedgerFacts, type WorkerTipLedgerFacts } from "./worktrees.js";
import { readHeadShaAndBranch } from "./mainline-watch.js";
import { nonInteractiveEnv, localNonInteractiveEnv, stripClaudeSessionTrailer, writeCommitMessageFile, cleanupCommitMessageFile } from "./writer.js";
import { pauseVaultAutoCommit, resumeVaultAutoCommit } from "../vault/versioner.js";
import { mergeCommitBlocksLinearization, MAX_MERGE_COMMITS_CHECKED } from "./merge-linearization.js";
import { isMergeGateRed } from "../orchestration/gate-semaphore.js";
import { noteBeforeLanding, takeBackLanding, landingWrites, STAGED_RESIDUE_ADVICE, type LandingNote } from "./landing-undo.js";
import { findOwnerBlocks, describeOwnerBlocks } from "./landing-preflight.js";
import { uncommittedMergeRule, autoMergedFromText, inMainCheckout, refusedInMainCheckout } from "./landing-merge-rules.js";
import { mergeSupport, formatPaths } from "./forward-preflight.js";
import { checkedOutBranch, emptiedMergeOptions, mergeStrategy, cherryPickArgs, fastForwardArgs, type MergeStrategy } from "./merge-args.js";
import { signatureRule, signatureRefusal } from "./signatures.js";

/**
 * Card dbc6f660 — batch the merge gate: gate K ready branches ONCE, land each on main. Canonical main is
 * mutated exactly once, at the fast-forward. See
 * docs/decisions/dbc6f660-batch-merge-forfeited-is-the-one-failure-mode-batching-worsens.md for the
 * owner-specified design and the forfeit failure mode.
 *
 * @decision 6801c0a1 — each candidate branch's own commits land individually (cherry-picked, oldest
 * first), never squashed via {@link mergeBranch}; the tip's Loom-Worker-Branch trailer is written only
 * after that commit is cherry-picked, never inherited from the pre-rebase sha.
 *
 * @decision d62dad73 — the Loom-Worker-Base/PathSet digest is computed against `batchHeadBefore` (the
 * landed base), never `merge-base(HEAD, branch)` (the pre-landing fork point) nor the tip's own `sha^`
 * once a branch lands more than one commit — both diverge once main has advanced past the fork point.
 *
 * @decision bc2240d7 — a merge commit in a branch's range is skipped only if it is a pure main-forward
 * (non-first parents already on the batch HEAD AND empty `diff-tree --cc`); otherwise the branch is
 * dropped with a reason. Never skip on the subject alone. See {@link landBranchCommitsIndividually}.
 *
 * RED BATCH / CONFLICT POLICY (owner directive — do not "improve" on this without re-reading the card):
 *  - A branch that won't land cleanly into the batch (a conflict on ANY of its own commits, a merge commit
 *    in its range, or any other cherry-pick/commit failure) is DROPPED WHOLESALE — every commit it already
 *    landed into the batch tip during this attempt is rolled back (the batch tip is reset to where it stood
 *    before this branch was attempted) — never a partial landing of some-but-not-all of one branch's own
 *    commits, and never aborts the whole batch.
 *  - A RED gate on the assembled batch is NOT bisected. The caller falls back to gating every ORIGINAL
 *    candidate individually (today's path) — measured cheaper than recursive bisection at the worker-cap-
 *    bounded batch sizes this repo can ever reach (K<=4; see the feasibility study).
 *  - Canonical main is FORFEITED (refused, not partially advanced) if it moved between the batch being cut
 *    and the fast-forward — the batch's single gate never validated whatever main became in the meantime.
 *
 * @decision 8ea85329 — this module has no HTML-entity backstop on a batched commit subject (unlike
 * the solo squash path's `mergeBranchLocked`) — a warn-only advisory covers it instead. Do not add a
 * hard refusal here, and do not read this file's silence on entities as coverage.
 */

const GIT_OP_TIMEOUT_MS = 15_000;

export interface BatchGitDeps {
  timeoutMs?: number;
  /** The op id of the merge_batch op running these calls; stamped on every quarantine this batch raises so
   *  a re-call can tell the raising op's own latch from an unrelated one (see `PendingOpRegistry`'s
   *  quarantine-raiser verdict). Absent (a direct/test caller) leaves the entry's `opId` unset. */
  raisingOpId?: string;
  gitFactory?: (repoPath: string, timeoutMs: number) => Pick<SimpleGit, "raw">;
  /** Card b801bad0 — the branch canonical HEAD was checked out on when `baseMainSha` (the batch's cut
   *  point) was resolved, passed through to {@link fastForwardCanonicalMain} so it can refuse a fast-forward
   *  that would land on a DIFFERENT branch (e.g. a `GitWriter.createBranch()` checkout that diverted the
   *  canonical checkout while this batch's gate was running — the sha-only forfeit check can't see this,
   *  since a fresh `checkout -b` moves to a branch pointing at the SAME commit). Optional: with none, the
   *  check BEFORE the fast-forward is the sha alone, and the checks after it expect the branch read at its
   *  start (a detached start names none). */
  expectedBaseBranch?: string;
  /** @decision 2267e8fa — TEST SEAM ONLY, a DIFFERENT seam than `gitFactory` above (that one's 2-arg
   *  shape has no `env` to assert on) — overrides the identity probe's own git construction. Production
   *  never sets this. */
  identityProbeGitFactory?: (cwd: string, timeoutMs: number, env: Record<string, string | undefined>) => Pick<SimpleGit, "raw">;
  /** @decision 3a5c5d4a — the real canonical repo, when `repoPath` passed to {@link boundedGit}/
   *  {@link boundedMergeGit} is the ephemeral `batchWorktreePath` rather than the canonical repo itself.
   *  Never defaulted — see `canonicalGit`'s own doc for why defaulting it to `repoPath` would be wrong. */
  trustedMainRoot?: string;
  /** Threaded straight into every {@link findLandedSquashCommit} call this module makes (the
   *  branch-gone ledger gate, card c13666c6) — see that field's own doc on `BoundedGitDeps`
   *  (git/worktrees.ts) for what it does and why it must stay opt-in. */
  goneBranchLedger?: GoneBranchLedgerFacts;
  /** @decision e8d4fdc3 — threaded straight into every {@link findLandedSquashCommit} call this module
   *  makes (same seam as `goneBranchLedger` above); see that field's own doc on `BoundedGitDeps`
   *  (git/worktrees.ts). Absent (every existing caller) ⇒ byte-identical to today. */
  workerTipLedger?: WorkerTipLedgerFacts;
  /**
   * Card 5933734e (child of d9332365, sibling of the solo path's own `commitTrailers` on
   * `BoundedGitDeps`, git/worktrees.ts): the project's resolved `orchestration.commitTrailers` — threaded
   * down from the one production caller (`mergeBatchTracked`, sessions/service.ts) the same way
   * `goneBranchLedger` above is. Defaults to `"on"` whenever absent/undefined — every existing direct
   * caller (every test file that constructs these deps without this key) stays byte-identical.
   * `commitTrailers:"off"` does NOT skip the in-process trailer-namespace audit
   * (`verifyLoomTrailersExactAndReadable`, inside {@link landBranchCommitsIndividually}) — it still runs
   * with `expected: {}`, and `verifyLoomNamespaceExact` still REJECTS any reserved Loom-* line it finds,
   * so a verified landing with trailers off is real proof the commit carries zero reserved-namespace
   * lines, not a skipped check. `commitLogBody` has no batch-path equivalent — a batch never assembles a
   * worker-commit-log body (see this file's header doc); do not add it here.
   */
  commitTrailers?: "on" | "off";
}

function boundedGit(repoPath: string, deps: BatchGitDeps): { git: Pick<SimpleGit, "raw">; timeoutMs: number } {
  const timeoutMs = deps.timeoutMs ?? GIT_OP_TIMEOUT_MS;
  const git = deps.gitFactory ? deps.gitFactory(repoPath, timeoutMs) : canonicalGit(repoPath, timeoutMs, undefined, undefined, undefined, deps.trustedMainRoot);
  return { git, timeoutMs };
}

/** Same seam as {@link boundedGit}, PLUS `localNonInteractiveEnv()` on the default factory — matching
 *  `git/worktrees.ts`'s own `boundedMergeGit` convention for a git WRITE (a cherry-pick's own commit step
 *  is exactly that class of call). `gitFactory`, when supplied (the test seam), is used as-is — mirrors
 *  `worktrees.ts`'s identical reasoning: a test injecting a fake doesn't need env scrubbing applied to it.
 *  @decision a746a3eb — `localNonInteractiveEnv()`, not `nonInteractiveEnv()`: this instance's `.raw()` is
 *  called directly (never through `killableCanonicalRaw`'s own raw-spawn path) against the ephemeral batch
 *  worktree, which never touches a remote — the transport family must be stripped, not left blocked. */
function boundedMergeGit(repoPath: string, deps: BatchGitDeps): { git: Pick<SimpleGit, "raw">; timeoutMs: number } {
  const timeoutMs = deps.timeoutMs ?? GIT_OP_TIMEOUT_MS;
  const git = deps.gitFactory ? deps.gitFactory(repoPath, timeoutMs) : canonicalGit(repoPath, timeoutMs, localNonInteractiveEnv(), undefined, undefined, deps.trustedMainRoot);
  return { git, timeoutMs };
}

/** {@link boundedMergeGit} on the batch worktree, but every exit other than 0 rejects. An injected factory stands in
 *  as it is. */
function strictBatchRaw(repoPath: string, batchWorktreePath: string, timeoutMs: number, deps: BatchGitDeps): (args: string[]) => Promise<string> {
  const git = deps.gitFactory?.(batchWorktreePath, timeoutMs)
    ?? canonicalGit(batchWorktreePath, timeoutMs, localNonInteractiveEnv(), undefined, undefined, defaultTrustedMainRoot(repoPath), undefined, true);
  return unansweredOnSilence((args) => withTimeout(git.raw(args), timeoutMs, "git (batch land, strict read)"));
}

const DIRTY_STATUS_MAX_ENTRIES = 10;

/** `git status --porcelain` lines for a result `reason`: bounded, and each quoted inert (file names are worker-chosen). */
export function describeDirtyStatus(porcelain: string): string {
  const lines = porcelain.split("\n").filter((l) => l !== "");
  const listed = lines.slice(0, DIRTY_STATUS_MAX_ENTRIES).map((l) => quoteUntrustedText(l, 120)).join(", ");
  return lines.length > DIRTY_STATUS_MAX_ENTRIES ? `${listed}, … and ${lines.length - DIRTY_STATUS_MAX_ENTRIES} more` : listed;
}

/** One ready branch offered to a batch — the caller (SessionService) resolves this from a worker session. */
export interface BatchCandidate {
  workerSessionId: string;
  taskId: string | null;
  branch: string;
  taskTitle?: string | null;
  /** Card bbccf470: the branch tip the caller VERIFIED (the reviewed-tip check). When set, assembly cherry-picks exactly this sha and never re-reads the branch ref,
   *  so a commit added after the check cannot ride into the batch; it is stripped from the landed/dropped rows. */
  tip?: string | null;
  /** @decision 0eaaa693 — this candidate's own `Session.cutBaseSha`, threaded through so {@link
   *  landBranchCommitsIndividually} can run the fork-point ancestry check before cherry-picking. REQUIRED
   *  (round 5) — null (grandfathered, never refused) must be an explicit caller choice, not an omission. */
  cutBaseSha: string | null;
}

export interface BatchLandedBranch extends BatchCandidate {
  /** The branch's TIP commit as landed on the batch worktree — the ONE commit (of possibly several this
   *  branch contributed) that carries the `Loom-Worker-Branch` trailer. NOT a squash commit, and NOT
   *  necessarily this branch's only new commit — see this file's own header doc for why the trailer lives
   *  here specifically. */
  sha: string;
  /** The tip commit's own subject line (the worker's OWN commit message, unmodified) — NOT a synthesized
   *  squash subject and NOT the task title (compare the solo squash path, which rewrites the subject to
   *  the task title; a batched landing preserves each worker commit exactly as authored). */
  subject: string;
  /** True when this candidate's content was already present (typically already-landed-elsewhere in the
   *  SAME batch's own ancestry, or already on main before the batch started) — no new commit was needed,
   *  `sha` names the commit that already carries its content. Mirrors the solo squash path's own
   *  `ALREADY_MERGED` classification. */
  noop?: boolean;
  /** How many of this branch's OWN commits carried a `Claude-Session:` trailer that
   *  {@link stripClaudeSessionTrailer} removed before landing — 0 when none did (the common case).
   *  Non-zero is worth surfacing rather than silently mutating a worker's message: it means a worker
   *  put harness attribution on its own commit, against this project's CLAUDE.md, and this landing path
   *  is what caught it. Omitted (not present) on a `noop` landing, which reuses an already-landed sha. */
  strippedTrailerCount?: number;
  /** How many lines in Loom's RESERVED trailer namespace (`Loom-Worker-*`/`Loom-Landed-*`, never line 0 —
   *  see {@link matchReservedLoomTrailerLine}) {@link stripReservedLoomTrailerLines} removed from this
   *  branch's OWN commit bodies before landing — 0 when none did (the common case). Non-zero means a
   *  worker's own commit carried a line in Loom's reserved namespace (e.g. an earlier
   *  `Loom-Worker-Branch:` paragraph quoted verbatim), which this landing path caught and stripped rather
   *  than refuse the whole batch for. Omitted (not present) on a `noop` landing, same posture as
   *  {@link strippedTrailerCount}.
   *  @decision 95940402 (round 4, R2) */
  strippedReservedLineCount?: number;
  /** Outcome of the tip commit's follow-up `Loom-Worker-Base`/`Loom-Worker-PathSet` amend (card d62dad73
   *  phase 2): `"stamped"` (ordinary case), `"failed"` (best-effort amend failed — degrades verification
   *  to `trailer-only`, card 1d3f500e), or `"disabled"` (card 5933734e — `commitTrailers:"off"`, amend
   *  never attempted; a caller must map this to `mergedVerification: null`, never a trailer tier with no
   *  trailer behind it). Omitted on a `noop` landing (no stamp attempted, distinct from `"failed"`). Never
   *  a defaulted-true boolean — always a value this call positively knows. Never fails the merge itself. */
  pathSetStamp?: "stamped" | "failed" | "disabled";
  /** The branch tip the batch ASSEMBLED from (card 42daa283). A commit a worker adds afterwards is not in the
   *  batch and not in this sha, so the finalizer compares the live tip against it and RETAINS the branch +
   *  worktree when it moved, rather than `branch -D`-ing a commit that never landed. */
  assembledTip?: string;
  /** @decision 45036494 — only a genuine `"forged"` namespace mismatch still aborts the batch (see
   *  `LandResult.headMoved`); `"displaced"`/`"unreadable"` land VERIFIED with this set instead.
   *
   *  Set when this branch's tip commit was kept VERIFIED despite a repo's own commit-msg hook moving
   *  ("displaced") or otherwise breaking the structural reader of ("unreadable") Loom's trailer paragraph
   *  — mirrors the solo path's own `MergeBranchResult.trailerAdvisory` (card f224632d). The caller
   *  (`mergeBatchTracked`, sessions/service.ts) files ONE deduped, low-severity advisory event for this,
   *  never a hold/refusal. Omitted on an ordinary, undisplaced landing. */
  trailerAdvisory?: "displaced" | "unreadable";
}

export interface BatchDroppedBranch extends BatchCandidate {
  reason: string;
  conflict?: boolean;
}

export interface BatchAssembleResult {
  landed: BatchLandedBranch[];
  dropped: BatchDroppedBranch[];
  /** TYPED (round 4, Code Review b2ebf41f) — true iff assembly STOPPED EARLY because a candidate's own
   *  landing quarantined the canonical repo (an unconfirmed tree-kill). `landed`/`dropped` reflect only
   *  what was processed before the stop; any REMAINING candidate was never attempted at all. The caller
   *  (`runBatchedMerge`) must treat this as an abort of the WHOLE batch — no gate, no fast-forward, no
   *  worktree removal — never a per-candidate drop it can shrug off and continue past. */
  quarantined?: boolean;
  /** True iff assembly STOPPED EARLY because a candidate's own FAILED rollback left this batch worktree's
   *  state unverified (see {@link LandResult.rollbackUnverified}). Same "stop early, no gate, no
   *  fast-forward" treatment as `quarantined` — but the canonical repo is never implicated, so the caller
   *  (`runBatchedMerge`) must NOT skip worktree removal or the per-candidate fallback on this flag. */
  rollbackUnverified?: boolean;
  /** @decision 043d83d2 (S1) — assembly stopped early: the batch worktree's own `HEAD` moved between two
   *  candidates (or before the first). Same stop-the-loop treatment as `quarantined`/`rollbackUnverified`;
   *  the caller must map this to its own `batchHeadMoved` — no per-candidate fallback. */
  headMoved?: boolean;
  /** Set alongside {@link headMoved}: the specific mismatch text from either the `initialHead`-vs-
   *  `baseMainSha` check (assembly's own top) or the per-candidate `expectedHeadBefore` check (inside
   *  {@link landBranchCommitsIndividually}). */
  headMovedReason?: string;
  /** @decision cb762c4b — assembly stopped early: the safety check refused a call in the CANONICAL repository.
   *  The caller must end the batch: no gate, no per-candidate fallback. */
  canonicalTrustRefusal?: boolean;
  /** Set alongside {@link canonicalTrustRefusal}: the refused candidate's reason. That candidate is not in `dropped`. */
  canonicalTrustReason?: string;
  /** The batch worktree's tip, as THIS LOOP's own landing results computed it — starts at `initialHead`,
   *  advances to a real (non-noop) candidate's own `sha` as it lands, unchanged across a `noop`. See
   *  {@link assembleBatchBranches}'s own header doc for the full reasoning (never a late re-read).
   *  @decision 043d83d2 — `undefined` only if even `initialHead` couldn't be read; the caller must refuse
   *  rather than fall back to an independently re-readable ref. */
  assembledTipSha?: string;
}

/** K = min(ready, maxWorkers) — FIXED, never adaptive. The owner ruled out an adaptive-K policy: batch
 *  size is already capped by concurrent-worker throughput, which the feasibility study's own measurement
 *  shows lands the fixed cap inside the model's optimum (K in [2,4], degrading only at K>=5, structurally
 *  unreachable under the cap). Do not make this a function of failure rate, gate reduction eligibility, or
 *  anything else — see the card's explicit prohibition. */
export function computeBatchSize(readyCount: number, maxWorkers: number): number {
  return Math.max(0, Math.min(readyCount, maxWorkers));
}

/** {@link landBranchCommitsIndividually}'s return shape — deliberately mirrors the solo squash path's own
 *  `mergeBranch` return (same field names/meanings for `ok`/`conflict`/`sha`/`subject`/`noop`/`reason`/
 *  `emptyKind`) so {@link assembleBatchBranches}'s classification loop below barely changed shape when this
 *  file stopped calling `mergeBranch` — only `sha`/`subject` now describe the branch's TIP commit (see
 *  {@link BatchLandedBranch}'s own doc), not a squash. */
interface LandResult {
  ok: boolean;
  conflict?: boolean;
  sha?: string;
  subject?: string;
  noop?: boolean;
  reason?: string;
  emptyKind?: MergeEmptyKind;
  strippedTrailerCount?: number;
  strippedReservedLineCount?: number;
  pathSetStamp?: "stamped" | "failed" | "disabled";
  /** The branch tip this landing was assembled from (resolved once, at the top of the land). */
  branchTip?: string;
  /** TYPED signal (round 4, Code Review b2ebf41f) — true iff `ok:false` because the CANONICAL repo is
   *  quarantined (already, or as of THIS call's own unconfirmed tree-kill), never inferred by parsing
   *  `reason` text. {@link assembleBatchBranches} checks this to ABORT THE WHOLE BATCH rather than drop
   *  one candidate and continue — a quarantined repo means an earlier commit in this SAME candidate's own
   *  range (or an earlier candidate's) may still be unconfirmed-alive, so nothing already landed in this
   *  batch worktree can be trusted to gate/fast-forward safely. */
  quarantined?: boolean;
  /** @decision cb762c4b — `ok:false` because git's safety check refused a call made in the CANONICAL repository:
   *  that ends the whole batch, ahead of `rollbackUnverified` and behind `quarantined`. */
  canonicalTrustRefusal?: boolean;
  /** True iff `ok:false` because a FAILED rollback left the batch worktree unverified (not provably back at
   *  `batchHeadBefore`) for a reason short of a tree-kill. {@link assembleBatchBranches} still aborts the
   *  whole batch on this, but — unlike `quarantined` — the mess is confined to a discarded worktree, never
   *  the canonical repo, so the caller MAY still fall back to gating every candidate individually. Precisely:
   *  the batch worktree shares canonical's ref/object store (same `.git`), but every mutating call in this
   *  function targets ONLY that worktree's own branch (`loom/batch-${opId}`, cut from its own throwaway
   *  taskId) — mainline, the canonical checkout, and its index are never touched here.
   *  @decision 0d372516 — never conflate this with `quarantined`; their callers react differently. */
  rollbackUnverified?: boolean;
  /** @decision 0eaaa693 — true iff `ok:false` because this candidate's recorded cut base is not an
   *  ancestor of the batch's current HEAD — a normal per-candidate DROP, never an abort of the batch. */
  forkPointDiverged?: boolean;
  /** @decision 0eaaa693 (round 3) — true iff `ok:false` because the ancestry probe itself THREW (a
   *  transient git error), never a confirmed divergence — a normal per-candidate DROP with its own
   *  honest "could not verify, re-confirm" wording, never the divergence remedy. */
  forkPointUnverified?: boolean;
  /** @decision 043d83d2 (S1) — `ok:false` because freshly-read `HEAD` no longer matches `expectedHeadBefore`
   *  (the tip {@link assembleBatchBranches} itself last landed) — a worker-writable-ref fact between two
   *  candidates. That caller stops the whole loop on this, like `quarantined`/`rollbackUnverified`. */
  headMoved?: boolean;
  /** @decision 45036494 — mirrors {@link BatchLandedBranch.trailerAdvisory}; set on `ok:true` only, never
   *  alongside `headMoved` (a `"forged"` mismatch still maps to `headMoved`, not this). */
  trailerAdvisory?: "displaced" | "unreadable";
}

/**
 * Whether the just-landed tree (`landedSha`) equals the EXPECTED 3-way merge of `batchHeadBefore` (the
 * batch's own state just before this candidate landed) and `branchTip` (the candidate's own reviewed
 * tip) — i.e. exactly what the SOLO squash path lands, since `merge-tree`'s own merge-base inference
 * resolves to the branch's last-merged main, the same ancestor the solo path's union-forward used.
 * `{conflict:true}`/`{error}` (fail closed, same "drop, don't fail" posture as every other check in this
 * function) when the 3-way merge itself can't be computed; otherwise the up-to-5 differing paths (empty
 * means a match).
 *
 * @decision bc2240d7 (round 2, card f01c219d) — a 3-way merge-tree comparison, not a per-touched-path
 * diff against the raw branchTip: the old check false-dropped a branch on an unrelated main advance and
 * false-negatived a branch-side merge resolution. Do not narrow this back to per-touched-path diffing.
 *
 * `git merge-tree --write-tree <A> <B>` exits 1 on a conflict WITHOUT throwing through simple-git (the
 * same non-zero-exit-reads-as-success gotcha this file's other checks already work around): the
 * resulting tree oid is the first line regardless of exit status, with conflict info following it on a
 * real conflict — so anything but exactly one oid line means a conflict, never a clean merge. Same output
 * parsing as `verifyReviewedTipChain`'s own reading of this same command (`worktrees.ts`) — that function
 * additionally pins `--attr-source=<prev>`, which this call does not (it reads the landed tree's own
 * `.gitattributes`, as the cherry-picks that produced it did). Needs git >= 2.38
 * (introduced `--write-tree`; the owner's host is 2.47, CI is `ubuntu-latest` — both well above the
 * floor); an older git's "unknown option" error is a real git error here, already fails closed below.
 */
export async function landedTreeDivergesFromExpected(
  git: Pick<SimpleGit, "raw">, cwd: string, batchHeadBefore: string, branchTip: string, landedSha: string, timeoutMs: number,
  opts: { repoPath?: string; gitFactory?: BatchGitDeps["gitFactory"] } = {},
): Promise<{ paths: string[]; conflict?: undefined; error?: undefined } | { paths?: undefined; conflict: true; error?: undefined } | { paths?: undefined; conflict?: undefined; error: ReturnType<typeof describeGitFailure> }> {
  let preview: { tree: string; conflict: boolean };
  try {
    preview = await mergeTreeVerdict(cwd, ["merge-tree", "--write-tree", batchHeadBefore, branchTip], timeoutMs, "git merge-tree --write-tree (batch land, content-check)",
      { repoPath: opts.repoPath ?? cwd, gitFactory: opts.gitFactory });
  } catch (e) {
    // @decision 2968815c — `error` carries a classified describeGitFailure(e) result (never a bare
    // `.message`), so the caller can render it through canonicalFailureMessage and a CanonicalGitRefusal's
    // guidance survives this render too.
    return { error: describeGitFailure(e) };
  }
  if (preview.conflict) return { conflict: true };
  const expectedTree = preview.tree;
  let landedTree: string;
  try {
    // @decision 868e0135 — `--end-of-options` before landedSha: a resolved sha, but round-2 CR retracted the compound-suffix exemption this relied on.
    landedTree = (await withTimeout(
      git.raw(["rev-parse", "--verify", "--end-of-options", `${landedSha}^{tree}`]), timeoutMs, "git rev-parse tree (batch land, content-check)",
    )).trim();
  } catch (e) {
    return { error: describeGitFailure(e) };
  }
  if (landedTree === expectedTree) return { paths: [] };
  // Plain `git diff` (no `--exit-code`) always exits 0 on success regardless of whether it found
  // differences, so this read has no exit-code gotcha to work around — unlike the `--quiet`/
  // `--is-ancestor` forms elsewhere in this file.
  let out: string;
  try {
    // @decision 4b559feb — `--end-of-options` before the first tree-ish positional: both are already
    // resolved tree ids, but an option-shaped value would otherwise be re-entered into diff's own option
    // parser; a single marker protects both trailing positionals.
    out = await withTimeout(
      git.raw(["diff", "--name-only", "--ignore-submodules=none", "--end-of-options", expectedTree, landedTree]),
      timeoutMs, "git diff --name-only (batch land, content-check)",
    );
  } catch (e) {
    return { error: describeGitFailure(e) };
  }
  const paths = [...new Set(out.split("\n").map((s) => s.trim()).filter(Boolean))];
  // @decision ba4a3a35 — the trees differ here, so an empty list is no answer and never a match.
  if (paths.length === 0) return { error: describeGitFailure(new GitUnansweredError("what differs from the reviewed content")) };
  return { paths };
}

// @decision 697be64a — the commit-message-via-temp-file helpers this card introduced moved to
// `writer.ts` (`writeCommitMessageFile`/`cleanupCommitMessageFile`, imported above) so
// `GitWriter.commit` can reuse them — never re-derive a second copy here.

/**
 * Land ONE candidate branch's own commits, INDIVIDUALLY, onto `batchWorktreePath`'s current HEAD — the
 * per-branch assembly step card 6801c0a1 rewrote (see this file's own header doc for the full rationale).
 *
 * Mechanism: cherry-pick every commit in `merge-base(HEAD, branch)..branch`, OLDEST FIRST, each as its own
 * commit (never squashed, never a merge commit), ALWAYS via `--no-commit` so its message passes through
 * {@link stripClaudeSessionTrailer} (card b7f965d2) before the one manual `git commit` that lands it —
 * this project's CLAUDE.md forbids that harness attribution trailer on EVERY worker commit, not just
 * whichever one happens to end a branch, and this is the only path that lands a worker's own commit
 * bodies verbatim, so it's the only place that trailer can otherwise reach mainline unfiltered (the solo
 * squash path, by contrast, never touches a worker's own commit bodies at all — see mergeBranchLocked).
 * Every commit's original author identity (name/email/date) is read and passed explicitly to that manual
 * commit, matching what cherry-pick's own auto-commit would have preserved. The LAST (tip) commit
 * ADDITIONALLY gets `Loom-Worker-Branch: <branch>` appended, PLUS `Loom-Worker-Base`/`Loom-Worker-PathSet`
 * (card d62dad73 phase 2) via a follow-up `git commit --amend` once the tip's real sha exists — every
 * earlier commit from this branch lands with its (trailer-stripped) message and nothing else appended.
 *
 * @decision d62dad73 — the PathSet base is `batchHeadBefore` (this branch's own pre-cherry-pick batch
 * tip), never the branch's own pre-landing diff (`merge-base(HEAD, branch)`) — they diverge once main
 * has advanced past the fork point.
 *
 * ALL-OR-NOTHING PER BRANCH: if ANY commit in the range fails to cherry-pick (a real conflict, or any
 * other failure), the cherry-pick is aborted and the batch worktree is HARD-RESET back to exactly where it
 * stood before this branch was attempted — so a branch never lands PART of its own commit range. This
 * mirrors the owner's "drop, don't fail" directive at the PER-BRANCH granularity the old squash-based
 * assembly got for free (a squash is atomic by construction; a multi-commit cherry-pick sequence is not,
 * so this function has to enforce that atomicity itself). The batch worktree has no concurrent writer of
 * its own during assembly (it's freshly cut, single-purpose, gated only AFTER this returns) — unlike the
 * canonical repo's own squash path, there is no "might be a human's WIP" concern here, so a plain
 * `reset --hard` is safe without the canonical path's own dirty-tree preconditions.
 */
async function landBranchCommitsIndividually(
  // @decision 0eaaa693 (round 5) — same required-`string | null` posture as {@link mergeBranch}'s own
  // param (worktrees.ts) — `= null` (not a bare `?`) excludes `undefined` from the type.
  repoPath: string, batchWorktreePath: string, branch: string, deps: BatchGitDeps, pinnedTip?: string | null, cutBaseSha: string | null = null,
  // @decision 043d83d2 (S1) — appended, optional: the tip {@link assembleBatchBranches}'s own loop expects
  // `batchHeadBefore` (read fresh below) to equal, right before THIS candidate lands. `undefined` (every
  // caller outside that one loop) skips the check entirely — unchanged behavior for every other caller.
  expectedHeadBefore?: string,
): Promise<LandResult> {
  // QUARANTINE CHECK — must run before any git call, ALWAYS against the CANONICAL repo (never the
  // ephemeral batch worktree path — see merge-quarantine.ts's own doc for why). A batch's own candidates
  // land SEQUENTIALLY onto the SAME `batchWorktreePath` (assembleBatchBranches' loop), so an active
  // quarantine found here can be a leftover an EARLIER candidate in THIS SAME batch raised, or one already
  // in effect from an entirely separate solo/batch attempt against this repo.
  const quarantineCheck = assertRepoNotQuarantined(repoPath);
  if (!quarantineCheck.ok) return { ok: false, quarantined: true, reason: `${branch}: ${quarantineCheck.reason}` };
  // @decision 3a5c5d4a — `batchWorktreePath` is an ephemeral worktree, never the canonical repo; pass
  // `repoPath` as the trusted root so a rewritten commondir pointer can't redirect this read.
  // @decision 3a5c5d4a (round 4, B-1) — resolve repoPath's own toplevel, never pass it bare.
  const { git, timeoutMs } = boundedMergeGit(batchWorktreePath, { ...deps, trustedMainRoot: defaultTrustedMainRoot(repoPath) });

  let branchTip: string;
  try {
    // @decision 56c10535 — a bare (or even refs/heads/-qualified, DWIM-reachable-when-missing) branch
    // revision resolves a decoy ahead of the real branch; use resolveBranchTip's exact lookup instead,
    // whenever there is no already-resolved `pinnedTip` sha to use directly.
    // @decision 5a432ac6 — `null` is a caller whose review check read no tip: never read the ref in its place.
    if (pinnedTip === null) return { ok: false, reason: `failed to resolve branch tip: the review check read no tip for ${branch} (it does not resolve to an exact refs/heads/${branch}, or git failed)` };
    let resolved = pinnedTip;
    if (resolved === undefined) {
      const tipRes = await resolveBranchTipChecked(batchWorktreePath, branch, deps);
      // Fail-closed either way; only the reason differs. The "missing" text is kept byte-identical deliberately, for log/grep continuity.
      if (!tipRes.ok) {
        return { ok: false, reason: tipRes.kind === "missing"
          ? `failed to resolve branch tip: ${branch} does not resolve to an exact refs/heads/${branch}`
          : `failed to resolve branch tip: git failed while reading refs/heads/${branch} (this is a git failure, not a missing branch): ${tipRes.detail}` };
      }
      resolved = tipRes.sha;
    }
    branchTip = (await withTimeout(
      // @decision 868e0135 — `--end-of-options` added: round-2 CR retracted the compound-suffix exemption this relied on.
      git.raw(["rev-parse", "--verify", "--end-of-options", `${resolved}^{commit}`]), timeoutMs, "git rev-parse branch (batch land)",
    )).trim();
  } catch (e) {
    // This read can carry a CanonicalGitRefusal (e.g. a commondir redirect) — route through
    // canonicalFailureMessage so its human guidance survives, not just the bare `.message`.
    const branchTipFailure = describeGitFailure(e);
    return { ok: false, reason: `failed to resolve branch tip: ${canonicalFailureMessage(branchTipFailure, branchTipFailure.text)}` };
  }

  let batchHeadBefore: string;
  try {
    batchHeadBefore = (await withTimeout(
      git.raw(["rev-parse", "HEAD"]), timeoutMs, "git rev-parse HEAD (batch worktree, pre-land)",
    )).trim();
  } catch (e) {
    const headFailure = describeGitFailure(e);
    return { ok: false, reason: `failed to read batch worktree HEAD: ${canonicalFailureMessage(headFailure, headFailure.text)}` };
  }

  // @decision 043d83d2 (S1) — a sibling worker moving this worker-writable worktree ref BETWEEN two
  // candidates (e.g. `reset --hard X`) would otherwise land THIS candidate's commits on top of X,
  // unreviewed — refuse before any further git call rather than cherry-pick onto an unverified base.
  if (expectedHeadBefore !== undefined && batchHeadBefore !== expectedHeadBefore) {
    return {
      ok: false, headMoved: true,
      reason: `${branch}: the batch worktree's HEAD (${batchHeadBefore.slice(0, 8)}) no longer matches the tip this batch's own assembly last landed (${expectedHeadBefore.slice(0, 8)}) — refusing before this candidate lands; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with between candidates`,
    };
  }

  // @decision 0eaaa693 — refuse (drop) a candidate whose fork point is off the batch's current lineage,
  // BEFORE the naive merge-base below (which — once cherry-picked commits already pollute the branch's
  // own history — would otherwise classify a cross-lineage candidate as a safe, ordinary ancestor).
  if (cutBaseSha !== undefined) {
    const ancestry = await checkCutBaseAncestry(git, timeoutMs, cutBaseSha, batchHeadBefore);
    if (ancestry.unknown) {
      // eslint-disable-next-line no-console
      console.warn(`[batch-merge] ${branch}: no recorded cut base (legacy worker) — landing without the fork-point ancestry check`);
    } else if (ancestry.probeFailed) {
      // @decision 2968815c — classify a structural trust refusal FIRST, same as mergeBranchLocked's own
      // sibling check (worktrees.ts) — this probe's error can be a CanonicalGitRefusal (checkCutBaseAncestry
      // always captures it as `probeErrorObject`), which is never a "transient, re-confirm" condition.
      const probeFailure = describeGitFailure(ancestry.probeErrorObject);
      if (probeFailure.refusal) {
        return { ok: false, reason: `${branch}: ${canonicalFailureMessage(probeFailure, probeFailure.text)}` };
      }
      // @decision 0eaaa693 (round 3) — a TRANSIENT git failure, never the divergence remedy: drop this
      // candidate (fail closed, nothing lands unverified) with its own honest wording — a re-confirm is
      // the right remedy here, not a recycle/fresh-worker dispatch.
      return {
        ok: false, forkPointUnverified: true,
        reason: `${branch}: could not verify this worker's fork point against the current batch lineage (git error: ${probeFailure.text}) — this looks like a transient git/host condition, not a confirmed divergence; re-confirm to re-check.`,
      };
    } else if (!ancestry.ok) {
      return {
        ok: false, forkPointDiverged: true,
        // @decision 0eaaa693 — same correction as the solo path (worktrees.ts): a recycle/rebase of THIS
        // worker can never clear this — recycleWorker carries the SAME recorded cutBaseSha forward, and a
        // rebase never re-derives it.
        reason: `${branch}: this worker's branch was cut from ${ancestry.cutBaseSha!.slice(0, 8)}, which is not an ancestor of the current batch lineage (${batchHeadBefore.slice(0, 8)}) — the canonical checkout moved to a different lineage while this worker was unmerged. This cannot be cleared by recycling or rebasing this worker. Remedy: either switch the canonical checkout back to the branch this worker was cut from, or re-dispatch the work on a fresh worker cut from the current mainline (e.g. cherry-pick these commits there).`,
      };
    }
  }

  // @decision 95940402 — `batchHeadBefore` (already read above), never a fresh literal "HEAD" re-resolve:
  // the same worker-writable-ref race this card's other fixes close, now for the merge-base/noop leg.
  let mergeBase: string;
  try {
    // @decision 868e0135 — `--end-of-options` right after "merge-base": both are resolved shas, but an
    // option-shaped value would otherwise re-enter merge-base's own option parser.
    mergeBase = (await withTimeout(
      git.raw(["merge-base", "--end-of-options", batchHeadBefore, branchTip]), timeoutMs, "git merge-base (batch land)",
    )).trim();
  } catch (e) {
    const mergeBaseFailure = describeGitFailure(e);
    return { ok: false, reason: `failed to compute merge-base: ${canonicalFailureMessage(mergeBaseFailure, mergeBaseFailure.text)}` };
  }

  if (mergeBase === branchTip) {
    // The branch's own tip is already an ancestor of the batch's current HEAD — nothing new to land
    // (typically: already landed by an earlier candidate in THIS batch, or already on main before the
    // batch was cut). Classify exactly like the solo path's own noop branch.
    // @decision e8d4fdc3 round 2 (honesty correction) — this arm's own ledger fallback is UNREACHABLE in
    // production (a real landing always cherry-picks a NEW commit, so `branchTip` never becomes an
    // ancestor this way); kept threaded for call-site consistency, not because this line exercises it.
    const looked = await lookUpLandedSquash(batchWorktreePath, branch, batchHeadBefore, deps);
    // Drops this candidate alone, with the reason; nothing was picked for it.
    if (looked.state === "unread") return { ok: false, reason: `could not tell whether it is already landed (${looked.why}); nothing was landed for it` };
    return looked.state === "landed"
      ? { ok: true, noop: true, emptyKind: "ALREADY_MERGED", sha: looked.sha, branchTip }
      : { ok: true, noop: true, emptyKind: "STAGE_EMPTY_RETRY", branchTip };
  }

  let strategy: MergeStrategy;
  try {
    strategy = mergeStrategy(await mergeSupport((args) => withTimeout(git.raw(args), timeoutMs, `git ${args[0]} (batch land)`), !deps.gitFactory));
  } catch (e) {
    const versionFailure = describeGitFailure(e);
    return { ok: false, reason: `failed to read the git version: ${canonicalFailureMessage(versionFailure, versionFailure.text)}` };
  }

  // @decision cb762c4b — every candidate's TIP gets git's own signature check before its commits are picked: the
  // fast-forward that later moves canonical main has the check off, for Loom's own assembled commit.
  try {
    const read = (args: string[]) => withTimeout(git.raw(args), timeoutMs, `git ${args[0]} (batch land, signature check)`);
    const canonical = await inMainCheckout(() => boundedGit(repoPath, deps));
    const current = await inMainCheckout(() => checkedOutBranch((args) => withTimeout(canonical.git.raw(args), canonical.timeoutMs, `git ${args[0]} (canonical, batch signature check)`)));
    const rule = await signatureRule(read, current);
    const verify = (args: string[]) => inMainCheckout(() => killableCanonicalRaw(repoPath, args, canonical.timeoutMs, "git verify-commit (batch land)", deps.gitFactory, nonInteractiveEnv()));
    const refusal = rule ? await signatureRefusal(read, verify, branchTip, rule) : undefined;
    if (refusal) return { ok: false, reason: `${branch}: ${refusal}` };
  } catch (e) {
    const signatureFailure = describeGitFailure(e);
    return { ok: false, ...(refusedInMainCheckout(e) ? { canonicalTrustRefusal: true } : {}), reason: `${branch}: could not check the branch's signature: ${canonicalFailureMessage(signatureFailure, signatureFailure.text)}` };
  }

  let commitShas: string[];
  try {
    // @decision 4b559feb — `--end-of-options` right before the range: both sides are resolved shas, but
    // an option-shaped value embedded in the range would otherwise be re-entered into rev-list's own
    // pseudo-revision recognition (e.g. `--all`).
    const out = await withTimeout(
      git.raw(["rev-list", "--reverse", "--end-of-options", `${mergeBase}..${branchTip}`]), timeoutMs, "git rev-list (batch land, commit range)",
    );
    commitShas = out.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    const commitRangeFailure = describeGitFailure(e);
    return { ok: false, reason: `failed to enumerate branch's commit range: ${canonicalFailureMessage(commitRangeFailure, commitRangeFailure.text)}` };
  }
  if (commitShas.length === 0) {
    return { ok: false, reason: "empty commit range — nothing to land" };
  }

  // @decision bc2240d7 — never relax either skip condition (see the file header): skipping a merge that
  // carries resolution content silently loses it; dropping every merge broke cancel-then-rebatch.
  let mergeShas: string[];
  try {
    // @decision 4b559feb — `--end-of-options` right before the range, same reason as the commit-range read above.
    mergeShas = (await withTimeout(
      git.raw(["rev-list", "--merges", "--end-of-options", `${mergeBase}..${branchTip}`]), timeoutMs, "git rev-list --merges (batch land, merge-commit probe)",
    )).split("\n").map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    const mergeProbeFailure = describeGitFailure(e);
    return { ok: false, reason: `${branch}: failed to probe for merge commits in range: ${canonicalFailureMessage(mergeProbeFailure, mergeProbeFailure.text)}` };
  }
  if (mergeShas.length > MAX_MERGE_COMMITS_CHECKED) {
    return { ok: false, reason: `${branch}: ${mergeShas.length} merge commits in its own range (more than ${MAX_MERGE_COMMITS_CHECKED} checked) — rebase onto main` };
  }
  for (const m of mergeShas) {
    let why: string | undefined;
    try {
      why = await mergeCommitBlocksLinearization(git, m, batchHeadBefore, timeoutMs, strictBatchRaw(repoPath, batchWorktreePath, timeoutMs, deps));
    } catch (e) {
      // @decision ba4a3a35 — nothing was picked yet; the candidate is not landed on an unanswered check.
      if (!(e instanceof GitUnansweredError)) throw e;
      return { ok: false, reason: `${branch}: merge commit ${m.slice(0, 7)} could not be checked: ${e.message}` };
    }
    if (why) return { ok: false, reason: `${branch}: merge commit ${m.slice(0, 7)} ${why} — rebase onto main` };
  }
  if (mergeShas.length > 0) {
    try {
      // @decision 4b559feb — `--end-of-options` right before the range, same reason as the commit-range read above.
      commitShas = (await withTimeout(
        git.raw(["rev-list", "--reverse", "--no-merges", "--end-of-options", `${mergeBase}..${branchTip}`]), timeoutMs, "git rev-list --no-merges (batch land, commit range)",
      )).split("\n").map((s) => s.trim()).filter(Boolean);
    } catch (e) {
      const noMergeRangeFailure = describeGitFailure(e);
      return { ok: false, reason: `${branch}: failed to enumerate branch's non-merge commits: ${canonicalFailureMessage(noMergeRangeFailure, noMergeRangeFailure.text)}` };
    }
    if (commitShas.length === 0) {
      return { ok: false, reason: `${branch}: only main-forward merge commit(s) in its range — no own commits to land` };
    }
  }

  // Card 2267e8fa: a cherry-pick's own commit step needs a resolvable identity exactly like
  // mergeMainIntoWorktree's `git merge --no-edit` does — falls back via the ONE shared helper
  // (resolveGitIdentityFallbackArgs, git/bounded.ts) ONLY when git itself can't determine one.
  // @decision 2267e8fa (card 7b59e981) — PER-ROLE env overrides, merged into each call's own explicit env below; the
  // manual "commit --author ..." call below already pins author via that flag (outranking everything),
  // so a committer-only fallback here never touches it.
  // @decision 3a5c5d4a (round 3, B2; round 4, B-1) — thread repoPath's resolved TOPLEVEL as the
  // probe's own `trustedMainRoot` (never bare repoPath), same as `boundedMergeGit` above; a refusal
  // here must fail this candidate closed, never be silently read as "identity resolvable".
  let identityEnv: Record<string, string>;
  try {
    identityEnv = await resolveGitIdentityFallbackArgs(
      batchWorktreePath, timeoutMs,
      deps.identityProbeGitFactory ?? (deps.gitFactory ? unpinnedProbeFactoryFromLegacy(deps.gitFactory) : undefined),
      nonInteractiveEnv(),
      defaultTrustedMainRoot(repoPath),
    );
  } catch (e) {
    // canonicalFailureMessage keeps a classified canonical-git refusal's human guidance here too —
    // `probeGitIdentResolvable` rethrows a CanonicalGitRefusal (e.g. a pinMismatch) verbatim.
    const identityProbeFailure = describeGitFailure(e);
    // canonicalFailureMessage's own refusal branches already open with "refused,"/"refusing," — dropping
    // "refused:" from this prefix avoids a literal doubled "refused: refused".
    return { ok: false, reason: `${branch}: identity-fallback probe: ${canonicalFailureMessage(identityProbeFailure, identityProbeFailure.text)}` };
  }

  // A rollback that itself FAILS (e.g. a canonicalGit refusal that also blocks `reset`) must not vanish: it is recorded here and appended to the failing
  // result's reason by `fail`, so a batch worktree left holding residue reads as such instead of as a clean refusal. (`cherry-pick --abort` erroring is
  // expected when no cherry-pick is in progress, so only the `reset --hard` outcome counts.)
  let rollbackIssue = "";
  // Set true the moment rollback's OWN mutating calls hit an unconfirmed tree-kill — folded into `fail`'s
  // returned LandResult below so a caller sees the TYPED flag, never just reason text.
  let quarantinedByRollback = false;
  // @decision 0d372516 — true iff the post-reset verification can't confirm a clean `batchHeadBefore` for a
  // reason SHORT of an unconfirmed tree-kill. Distinct from `quarantinedByRollback`: never fold the two.
  let rollbackVerificationFailed = false;
  // Auto-clear hook: once a kill's real confirmation eventually settles — regardless of whether the outer
  // `killableCanonicalRaw` call already gave up first — lift a quarantine THIS invocation may have
  // entered, against the CANONICAL repo (never the batch worktree path).
  //
  // `raisedToken` (round 6, Code Review #5) — COMPARE-AND-CLEAR: this invocation raises at most one
  // quarantine (every raise site below returns immediately), so a single mutable slot holds the token
  // {@link enterMergeQuarantine} returns; the auto-clear presents that SAME token back, so it can never
  // clear a DIFFERENT op's (still-active, differently-tokened) quarantine on this repo.
  let raisedToken: string | undefined;
  const onTreeDeathSettled = (confirmed: boolean): void => {
    if (confirmed && raisedToken) clearMergeQuarantineByToken(repoPath, raisedToken);
  };
  // @decision 24c0bdba — kill-confirmed: this rollback mutates the same batch worktree a LATER cherry-
  // pick/commit in this loop will touch — an orphaned child here must never survive to corrupt that.
  const rollback = async (): Promise<void> => {
    try {
      await killableCanonicalRaw(batchWorktreePath, ["cherry-pick", "--abort"], timeoutMs, "git cherry-pick --abort (batch land)", deps.gitFactory, nonInteractiveEnv(), onTreeDeathSettled, repoPath);
    } catch (e) {
      // @decision bde5d1fe — already quarantined at the re-check (never THIS call's own kill) — refuse,
      // never re-raise (no kill happened here to auto-clear later).
      if (e instanceof RepoQuarantinedError) { quarantinedByRollback = true; rollbackIssue = e.message; return; }
      // Round 4: even this best-effort abort quarantines the CANONICAL repo on an unconfirmed kill — an
      // orphaned abort could still be mutating the SAME worktree a later candidate is about to touch.
      if (treeDeathUnconfirmed(e)) {
        raisedToken = enterMergeQuarantine(repoPath, branch, unconfirmedKillReason("batch rollback (cherry-pick --abort) could not be confirmed dead after a kill"), deps.raisingOpId);
        quarantinedByRollback = true; rollbackIssue = describeGitFailure(e).text; return;
      }
      /* otherwise best-effort, as before: expected when no cherry-pick is in progress */
    }
    let resetError: unknown;
    try {
      await killableCanonicalRaw(batchWorktreePath, ["reset", "--hard", batchHeadBefore], timeoutMs, "git reset --hard (batch land rollback)", deps.gitFactory, nonInteractiveEnv(), onTreeDeathSettled, repoPath);
    } catch (e) {
      if (e instanceof RepoQuarantinedError) { quarantinedByRollback = true; rollbackIssue = e.message; return; }
      if (treeDeathUnconfirmed(e)) {
        raisedToken = enterMergeQuarantine(repoPath, branch, unconfirmedKillReason("batch rollback (reset --hard) could not be confirmed dead after a kill"), deps.raisingOpId);
        quarantinedByRollback = true; rollbackIssue = describeGitFailure(e).text; return;
      }
      resetError = e;
    }
    // @decision 0d372516 — verify HEAD == batchHeadBefore UNCONDITIONALLY, whether or not reset --hard
    // itself threw: a non-throwing reset is not itself proof the worktree is clean.
    //
    // @decision 2968815c — these probe reads CAN be refused too (a CanonicalGitRefusal is not limited to
    // mutating calls); the catch below routes through canonicalFailureMessage so that guidance survives,
    // same as resetErrorMessage above.

    // resetError can itself be a classified canonical-git refusal (e.g. a pinMismatch surfacing mid-
    // rollback) — route through canonicalFailureMessage so its guidance survives here too, not just the
    // 400-char-capped raw text. Prefixed with "reset --hard" so a bare "nothing changed" downstream
    // clearly refers to the RESET, not the batch landing as a whole — when it IS a refusal,
    // canonicalFailureMessage's own output already opens with "refused,"/"refusing," so the prefix omits
    // its own "refused:" there to avoid a literal doubled "refused: refused". An ORDINARY git error (an
    // index.lock, a non-tree-death timeout) is NOT a refusal at all — calling it "refused" would be false
    // (it may have left a partial write, unlike a genuine refusal's "nothing changed"), so that fallback
    // branch says "failed:" instead.
    const resetErrorDescribe = resetError ? describeGitFailure(resetError) : undefined;
    const resetErrorMessage = resetErrorDescribe
      ? (resetErrorDescribe.refusal
          ? `reset --hard: ${canonicalFailureMessage(resetErrorDescribe, resetErrorDescribe.text)}`
          : `reset --hard failed: ${canonicalFailureMessage(resetErrorDescribe, resetErrorDescribe.text)}`)
      : undefined;
    try {
      const head = (await withTimeout(git.raw(["rev-parse", "HEAD"]), timeoutMs, "git rev-parse HEAD (batch rollback probe)")).trim();
      const dirty = (await withTimeout(git.raw(["status", "--porcelain", "--untracked-files=no"]), timeoutMs, "git status (batch rollback probe)")).trim();
      // An EMPTY cherry-pick leaves CHERRY_PICK_HEAD behind with a clean tree, so that must be absent too (`-q --verify` prints nothing when it is).
      const inProgress = (await withTimeout(git.raw(["rev-parse", "-q", "--verify", "CHERRY_PICK_HEAD"]), timeoutMs, "git rev-parse CHERRY_PICK_HEAD (batch rollback probe)")).trim();
      if (head === batchHeadBefore && dirty === "" && inProgress === "") return;
      rollbackVerificationFailed = true;
      const why = `${inProgress === "" ? "" : "; a cherry-pick is still open"}${dirty === "" ? "" : `; dirty: ${describeDirtyStatus(dirty)}`}`;
      rollbackIssue = resetErrorMessage ?? `batch worktree is not clean after rollback (HEAD=${head || "?"}, expected ${batchHeadBefore}${why})`;
    } catch (e) {
      // cannot prove it clean — fail closed, whether or not reset --hard itself threw. Routes through
      // canonicalFailureMessage (not a bare `.message` render) so a CanonicalGitRefusal surfacing on one
      // of these probe reads keeps its own human guidance.
      rollbackVerificationFailed = true;
      const verifyProbeFailure = describeGitFailure(e);
      rollbackIssue = resetErrorMessage ?? `failed to verify the rollback left a clean tree: ${canonicalFailureMessage(verifyProbeFailure, verifyProbeFailure.text)}`;
    }
  };
  const fail = <T extends { reason?: string }>(r: T): T & { quarantined?: boolean; rollbackUnverified?: boolean } => {
    const withReason = rollbackIssue ? { ...r, reason: `${r.reason} (ROLLBACK FAILED — the batch worktree may hold residue: ${rollbackIssue})` } : r;
    if (quarantinedByRollback) return { ...withReason, quarantined: true };
    if (rollbackVerificationFailed) return { ...withReason, rollbackUnverified: true };
    return withReason;
  };

  let strippedTrailerCount = 0;
  // @decision 95940402 (round 4, R2) — how many RESERVED Loom-* lines (never line 0, see A2's own check
  // above) `stripReservedLoomTrailerLines` removed across this branch's own commits, 0 in the common case.
  let strippedReservedLineCount = 0;
  // Card 5933734e: never a defaulted-true boolean — "disabled" when trailers are off (the amend below is
  // never attempted at all), "stamped" otherwise unless the amend genuinely fails (set to "failed" below).
  let pathSetStamp: "stamped" | "failed" | "disabled" = deps.commitTrailers === "off" ? "disabled" : "stamped";
  // Tracks HEAD across iterations so each commit's own `git commit` can be verified to have actually
  // moved HEAD — see the empty-commit check right after the commit call below for why this can't just
  // be inferred from the commit call resolving.
  let currentHead = batchHeadBefore;
  // @decision 95940402 — the parent+tree this candidate's OWN last landing commit must verify against,
  // captured fresh on every iteration (so they always describe the LAST one once the loop ends) and used
  // for the final post-loop verify below — never re-derived from a late re-read of HEAD.
  let lastExpectedParent: string | undefined;
  let lastExpectedTree: string | undefined;
  // @decision 95940402 (round 2) — the PathSet digest THIS process actually computed for the amend
  // below, so the final post-loop verify can confirm the landed tip's own trailer matches it (never a
  // forger's own planted value), rather than trusting the trailer's mere presence.
  let computedPathSetDigest: string | undefined;
  for (let i = 0; i < commitShas.length; i++) {
    const sha = commitShas[i]!;
    const isLast = i === commitShas.length - 1;
    // @decision a32533a1 — do not coerce or rewrite a batched commit's subject to the card title; it
    // lands verbatim, unlike a solo merge's title-coerced squash (toConventionalSubject never runs here).
    //
    // EVERY commit cherry-picks with `--no-commit` (never auto-commits) so its message passes through
    // `stripClaudeSessionTrailer` before the one manual `git commit` that lands it — see this function's
    // own doc for why that can't be limited to just the tip.
    let cherryPickSaid = "";
    try {
      // @decision 24c0bdba — kill-confirmed: mutates the same worktree index the commit below (and any
      // later candidate in this loop) will also touch.
      cherryPickSaid = await killableCanonicalRaw(
        batchWorktreePath, cherryPickArgs(strategy, sha),
        timeoutMs, "git cherry-pick (batch land)", deps.gitFactory, { ...nonInteractiveEnv(), ...identityEnv }, onTreeDeathSettled, repoPath,
      );
    } catch (e) {
      // @decision bde5d1fe — already quarantined at the re-check (never THIS call's own kill) — refuse
      // directly; rollback() would just refuse too, so skip it (nothing this call mutated).
      if (e instanceof RepoQuarantinedError) {
        return { ok: false, quarantined: true, reason: `${branch}: cherry-pick of ${sha.slice(0, 7)} refused — canonical repo is quarantined: ${e.message}` };
      }
      // @decision 24c0bdba — fail CLOSED + QUARANTINE on an unconfirmed tree-kill: rollback()'s own reset
      // --hard would race whatever might still be alive, never touch the worktree further in that case.
      if (treeDeathUnconfirmed(e)) {
        raisedToken = enterMergeQuarantine(repoPath, branch, unconfirmedKillReason(`cherry-pick of ${sha.slice(0, 7)} could not be confirmed dead after a kill`), deps.raisingOpId);
        return { ok: false, quarantined: true, reason: `${branch}: cherry-pick of ${sha.slice(0, 7)}'s git process tree could not be confirmed dead after a kill — refusing further cleanup to avoid racing it; the batch worktree may need manual inspection: ${(e as Error).message}` };
      }
      // @decision 3a5c5d4a — a CanonicalGitRefusal is thrown BEFORE any git process runs: nothing was
      // mutated, so skip rollback() (it would be refused the same way, dressing a clean refusal up as
      // "the batch worktree needs recovery") — same short-circuit as the solo squash path.
      const cherryPickFailure = describeGitFailure(e);
      if (cherryPickFailure.refusal) {
        return { ok: false, reason: `${branch}: ${canonicalFailureMessage(cherryPickFailure, cherryPickFailure.text)}` };
      }
      let conflicted = false;
      try {
        conflicted = (await withTimeout(git.raw(["ls-files", "--unmerged"]), timeoutMs, "git ls-files --unmerged (batch land)")).trim() !== "";
      } catch { /* treat as a non-conflict failure below */ }
      await rollback();
      return conflicted
        ? fail({ ok: false, conflict: true, reason: `${branch}: conflict cherry-picking ${sha.slice(0, 7)} onto the batch` })
        : fail({ ok: false, reason: `${branch}: cherry-pick of ${sha.slice(0, 7)} failed: ${cherryPickFailure.text}` });
    }
    // @decision 2eb78eb2 — detect an ALREADY-PRESENT (redundant) commit's empty stage EXPLICITLY, before
    // the manual commit below, via `git diff --cached --name-only` (not `--quiet`, whose exit-code signal
    // is indistinguishable from any other `.raw()` failure here) — so a redundant drop reads distinctly.
    // @decision 95940402 (round 3) — compares against the PINNED expected parent explicitly, never an
    // implicit HEAD: an implicit HEAD re-resolves at call time, exactly the worker-writable-ref race this
    // card's other checks already close.
    const expectedParentForThisCommit = currentHead;
    let stagedPaths: string;
    try {
      // @decision 4b559feb — `--end-of-options` before the bare ref positional: `expectedParentForThisCommit`
      // is pinned HEAD, but an option-shaped value would otherwise be re-entered into diff's own option parser.
      stagedPaths = await withTimeout(
        git.raw(["diff", "--cached", "--name-only", "--end-of-options", expectedParentForThisCommit]), timeoutMs, "git diff --cached --name-only (batch land, empty-stage probe)",
      );
    } catch (e) {
      await rollback();
      // @decision 2968815c — this probe runs AFTER the cherry-pick already landed into the batch
      // worktree (rollback() above either already undid it or reports why it couldn't) — route through
      // canonicalFailureMessage so a CanonicalGitRefusal's human guidance survives here too.
      const stagedProbeFailure = describeGitFailure(e);
      return fail({ ok: false, reason: `${branch}: failed to probe staged changes after cherry-picking ${sha.slice(0, 7)}: ${canonicalFailureMessage(stagedProbeFailure, stagedProbeFailure.text)}` });
    }
    if (stagedPaths.trim() === "") {
      // DoD-2's deliberate choice (b): the CONSERVATIVE default. This does NOT skip just the redundant
      // commit and continue landing the rest of the branch — a commit silently skipped is a commit nobody
      // reviewed the absence of. The whole branch drops, exactly like every other failure in this loop,
      // with an honest reason instead of a misleading one.
      await rollback();
      return fail({ ok: false, reason: `${branch}: cherry-pick of ${sha.slice(0, 7)} produced an empty commit — its content was already present in the batch tree; dropping this branch rather than risk amending an unrelated commit` });
    }
    // @decision cb762c4b — per picked commit: what was just staged must be what the same pick gives under the
    // committed merge rules alone (git/landing-merge-rules.ts).
    try {
      const inTree = (args: string[]) => withTimeout(git.raw(args), timeoutMs, `git ${args[0]} (batch land, merge rule check)`);
      const rule = await uncommittedMergeRule({
        repoPath, timeoutMs, gitFactory: deps.gitFactory, raw: inTree,
        preview: (cwd, args, env) => mergeTreeVerdict(cwd, args, timeoutMs, "git merge-tree (batch rule check)", { repoPath, gitFactory: deps.gitFactory, trustedMainRoot: cwd, env }),
        head: expectedParentForThisCommit, theirs: sha, base: (await inTree(["rev-parse", "--verify", "--end-of-options", `${sha}^`])).trim(),
        tree: (await inTree(["write-tree"])).trim(),
        autoMerged: async () => autoMergedFromText(cherryPickSaid),
      });
      if (rule) {
        await rollback();
        return fail({ ok: false, reason: `${branch}: cherry-pick of ${sha.slice(0, 7)} refused: ${rule}` });
      }
    } catch (e) {
      await rollback();
      const ruleFailure = describeGitFailure(e);
      return fail({ ok: false, ...(refusedInMainCheckout(e) ? { canonicalTrustRefusal: true } : {}), reason: `${branch}: could not check the merge rules of ${sha.slice(0, 7)}: ${canonicalFailureMessage(ruleFailure, ruleFailure.text)}` });
    }
    // Read the ORIGINAL message + author identity (name/email/date), then commit manually — preserving
    // authorship explicitly, since a bare `git commit` here would otherwise stamp the CURRENT committer
    // identity as author too, losing the worker's own authorship (true for every commit, not just the tip).
    let originalMessage: string;
    let authorName: string;
    let authorEmail: string;
    let authorDate: string;
    try {
      // @decision 868e0135 — `--end-of-options` before `sha` on all four reads: MEASURED, `git log -1
      // --format=%B --all` silently succeeds and returns a DIFFERENT commit's message instead of erroring
      // when `sha` is option-shaped.
      originalMessage = (await withTimeout(git.raw(["log", "-1", "--format=%B", "--end-of-options", sha]), timeoutMs, "git log -1 (batch land, original message)")).replace(/\s+$/, "");
      authorName = (await withTimeout(git.raw(["log", "-1", "--format=%an", "--end-of-options", sha]), timeoutMs, "git log -1 (batch land, author name)")).trim();
      authorEmail = (await withTimeout(git.raw(["log", "-1", "--format=%ae", "--end-of-options", sha]), timeoutMs, "git log -1 (batch land, author email)")).trim();
      authorDate = (await withTimeout(git.raw(["log", "-1", "--format=%aI", "--end-of-options", sha]), timeoutMs, "git log -1 (batch land, author date)")).trim();
    } catch (e) {
      await rollback();
      // @decision 2968815c — same reasoning as the empty-stage probe's own catch just above.
      const metadataReadFailure = describeGitFailure(e);
      return fail({ ok: false, reason: `${branch}: failed to read original commit metadata for ${sha.slice(0, 7)}: ${canonicalFailureMessage(metadataReadFailure, metadataReadFailure.text)}` });
    }
    // A reserved-key SUBJECT is a distinct hazard from a reserved line in the BODY:
    // `stripReservedLoomTrailerLines` below deliberately never touches line 0, so a one-line worker
    // commit whose own subject IS a reserved line becomes a non-final-paragraph reserved line once the
    // tip's real trailer is appended after a blank line — `verifyLoomNamespaceExact` (correctly) refuses
    // that as a forgery, which maps to `batchHeadMoved` and ABORTS THE WHOLE BATCH (`assembleBatchBranches`
    // never falls back per-candidate on that outcome) — the wrong remedy for a WORKER-authored defect,
    // not a racer's tamper.
    //
    // @decision 95940402 (round 4, A2) — catch it here instead: drop ONLY this candidate, before anything
    // is committed; it falls back to the ordinary solo merge path, where card f224632d's own check applies.
    const rawSubject = (originalMessage.split(/\r?\n/)[0] ?? "").trim();
    if (matchReservedLoomTrailerLine(rawSubject)) {
      await rollback();
      return fail({
        ok: false,
        reason: `${branch}: commit ${sha.slice(0, 7)}'s own subject line is a reserved Loom trailer line ("${rawSubject}") — dropping this branch rather than risk a reader treating a worker-authored line as a genuine Loom trailer; it will be retried via the ordinary solo merge path`,
      });
    }
    const { message: cleanedMessage, stripped } = stripClaudeSessionTrailer(originalMessage);
    if (stripped) strippedTrailerCount++;
    // @decision 95940402 (round 4, R2) — strip any OTHER reserved Loom trailer line the worker's own
    // commit body happens to carry (the real 5e323196/6cc1333f shape: an earlier `Loom-Worker-Branch:`
    // paragraph quoted verbatim) BEFORE this candidate's message is built — never refuse the whole batch
    // for a line Loom itself is about to overwrite anyway. Chained right after the Claude-Session strip,
    // same spot, so by the time `finalMessage` is built the worker's own body is already clean of both.
    const { message: reservedStrippedMessage, strippedCount: reservedStrippedThisCommit } = stripReservedLoomTrailerLines(cleanedMessage);
    if (reservedStrippedThisCommit > 0) strippedReservedLineCount += reservedStrippedThisCommit;
    // Card 5933734e: the `Loom-Worker-Branch` trailer is skipped entirely when `commitTrailers` is "off" —
    // same shape as the non-tip case (no reserved line appended at all).
    const finalMessage = isLast && deps.commitTrailers !== "off" ? `${reservedStrippedMessage}\n\nLoom-Worker-Branch: ${branch}\n` : `${reservedStrippedMessage}\n`;
    // @decision 458028ae — predict git's own commit cleanup here, before committing, and drop ONLY this
    // candidate on any non-ok kind — a worker message that collapses to nothing but blank lines would
    // otherwise promote the tip's trailer into the subject with no paragraph boundary left to recover it.
    const expectedPlainTrailers: Record<string, string> = isLast && deps.commitTrailers !== "off" ? { "Loom-Worker-Branch": branch } : {};
    const predictedMessage = predictGitCleanupWhitespace(finalMessage);
    // @decision 75199847 — do not rely on `verifyLoomTrailersExactAndReadable` alone to catch an EMPTY
    // predicted message: with `{}` expected (the non-tip case) it reports `ok:true` vacuously, since
    // nothing is expected — check emptiness here, first, instead.
    if (predictedMessage === "") {
      await rollback();
      return fail({
        ok: false,
        reason: `${branch}: commit ${sha.slice(0, 7)}'s message would be empty after git's own commit cleanup (predicted) — git would abort this commit outright; dropping this branch rather than land into a generic failure; it will be retried via the ordinary solo merge path`,
      });
    }
    const predictedCleanup = verifyLoomTrailersExactAndReadable(predictedMessage, expectedPlainTrailers);
    if (!predictedCleanup.ok) {
      await rollback();
      return fail({
        ok: false,
        reason: `${branch}: commit ${sha.slice(0, 7)}'s message would land ${predictedCleanup.kind} after git's own commit cleanup (predicted) — dropping this branch rather than land an unreadable or forged trailer; it will be retried via the ordinary solo merge path`,
      });
    }
    // @decision 75199847 — write via a temp file, never `-m`: a body over ~32K chars hits the Windows
    // argv ceiling under `-m` (measured ENAMETOOLONG); `-F <file>` has no such limit. A write failure here
    // drops the candidate (named reason below), same remedy as any other pre-commit drop in this function.
    let messageFile: { dir: string; file: string };
    try {
      messageFile = await writeCommitMessageFile(finalMessage, "loom-batch-commit-");
    } catch (e) {
      await rollback();
      return fail({ ok: false, reason: `${branch}: failed to write commit ${sha.slice(0, 7)}'s message to a temp file before landing — dropping this branch rather than fall back to passing it via argv; it will be retried via the ordinary solo merge path: ${(e as Error).message}` });
    }
    // @decision 95940402 — capture the staged tree in this SAME pre-commit window as the parent pin
    // below (card c862f14c's load-bearing adjacency rule, ported from mergeBranchLocked): no git call may
    // land between this capture and the commit, or a later read can't prove it reflects what was staged.
    let preCommitTree: string;
    // @decision 75199847 — declared above, OUTSIDE this try/finally: read again below, after it ends.
    try {
      try {
        preCommitTree = (await withTimeout(git.raw(["write-tree"]), timeoutMs, "git write-tree (batch land, pre-commit tree capture)")).trim();
      } catch (e) {
        await rollback();
        // @decision 2968815c — same reasoning as the empty-stage probe's own catch above.
        const treeCaptureFailure = describeGitFailure(e);
        return fail({ ok: false, reason: `${branch}: failed to capture the staged tree before landing ${sha.slice(0, 7)}: ${canonicalFailureMessage(treeCaptureFailure, treeCaptureFailure.text)}` });
      }
      try {
        // @decision 24c0bdba — kill-confirmed: an orphaned child here must never later land onto whatever
        // this SAME worktree happens to be staging by the time it resumes (rollback, or the next candidate).
        await killableCanonicalRaw(
          batchWorktreePath, ["commit", "--author", `${authorName} <${authorEmail}>`, "--date", authorDate, "--cleanup=whitespace", "-F", messageFile.file],
          timeoutMs, "git commit (batch land)", deps.gitFactory, { ...nonInteractiveEnv(), ...identityEnv }, onTreeDeathSettled, repoPath,
        );
      } catch (e) {
        // @decision bde5d1fe — already quarantined at the re-check (never THIS call's own kill) — refuse
        // directly, same reasoning as the cherry-pick catch above.
        if (e instanceof RepoQuarantinedError) {
          return { ok: false, quarantined: true, reason: `${branch}: commit failed landing ${sha.slice(0, 7)} — refused: canonical repo is quarantined: ${e.message}` };
        }
        // @decision 24c0bdba — fail CLOSED + QUARANTINE on an unconfirmed tree-kill, same reasoning as the
        // cherry-pick catch above.
        if (treeDeathUnconfirmed(e)) {
          raisedToken = enterMergeQuarantine(repoPath, branch, unconfirmedKillReason(`commit landing ${sha.slice(0, 7)} could not be confirmed dead after a kill`), deps.raisingOpId);
          return { ok: false, quarantined: true, reason: `${branch}: commit failed landing ${sha.slice(0, 7)} — its git process tree could not be confirmed dead after a kill; refusing further cleanup to avoid racing it, the batch worktree may need manual inspection: ${(e as Error).message}` };
        }
        // @decision 3a5c5d4a — same refusal short-circuit as the cherry-pick catch above.
        const commitFailure = describeGitFailure(e);
        if (commitFailure.refusal) {
          return { ok: false, reason: `${branch}: ${canonicalFailureMessage(commitFailure, commitFailure.text)}` };
        }
        await rollback();
        return fail({ ok: false, reason: `${branch}: commit failed while landing commit ${sha.slice(0, 7)}: ${(e as Error).message}` });
      }
    } finally {
      cleanupCommitMessageFile(messageFile.dir);
    }
    // FAIL CLOSED on an empty commit (card 43a9182d) — a BACKSTOP behind the explicit empty-stage probe
    // above (card 2eb78eb2), which already catches the ordinary "nothing staged" case before the manual
    // commit is even attempted. This assertion stays as defense-in-depth for the residual case where the
    // stage was non-empty (so the probe above passed) yet the commit still produces no net change and HEAD
    // doesn't move. Left unchecked, control would fall through to the tip-only Loom-Worker-Base/PathSet
    // amend below, which unconditionally amends WHATEVER HEAD currently is — silently rewriting a PRIOR,
    // unrelated commit (e.g. an earlier candidate's own genuinely-new commit this same run) with this
    // branch's message and trailers. Assert the OBSERVABLE (HEAD actually moved) rather than pattern-
    // matching the resolved output text, which is locale- and git-version-fragile.
    let newHead: string;
    try {
      newHead = (await withTimeout(
        git.raw(["rev-parse", "HEAD"]), timeoutMs, "git rev-parse HEAD (batch land, post-commit verify)",
      )).trim();
    } catch (e) {
      await rollback();
      // @decision 2968815c — same reasoning as the empty-stage probe's own catch above; the manual
      // `git commit` call already ran by this point.
      const postCommitVerifyFailure = describeGitFailure(e);
      return fail({ ok: false, reason: `${branch}: failed to verify commit landed for ${sha.slice(0, 7)}: ${canonicalFailureMessage(postCommitVerifyFailure, postCommitVerifyFailure.text)}` });
    }
    if (newHead === currentHead) {
      await rollback();
      return fail({ ok: false, reason: `${branch}: cherry-pick of ${sha.slice(0, 7)} produced an empty commit — its content was already present in the batch tree; dropping this branch rather than risk amending an unrelated commit` });
    }
    // @decision 95940402 — `newHead !== currentHead` alone never proves `newHead` is OUR commit; a
    // same-tree forged substitute would pass that check trivially. Verify parent+tree before trusting it,
    // and never rollback() on a mismatch — this outcome discards the whole worktree regardless.
    const verifiedPlain = await verifyCommitParentAndTree(git, timeoutMs, newHead, expectedParentForThisCommit, preCommitTree);
    if (!verifiedPlain.ok) {
      // A caught git-read failure (`errorDetail` set) renders through canonicalFailureMessage so a real
      // CanonicalGitRefusal's guidance survives; a genuine mismatch (no `errorDetail`) keeps the sentence
      // below. An ORDINARY (non-refusal) read failure gets the tamper hint appended too — typed on
      // `errorDetail.refusal`, never by matching text — since nothing proved that HEAD is safe either.
      //
      // @decision 37fd19c5 — never drop the tamper hint for a non-refusal `errorDetail` without replacing
      // it with an equally strong caution; an ordinary read failure proves nothing safe about this HEAD.
      return {
        ok: false, headMoved: true,
        reason: verifiedPlain.errorDetail
          ? `${branch}: could not verify the batch worktree's HEAD after landing ${sha.slice(0, 7)} (${newHead.slice(0, 8)}) as the commit this call just made — ${canonicalFailureMessage(verifiedPlain.errorDetail, verifiedPlain.errorDetail.text)}${verifiedPlain.errorDetail.refusal ? "" : " — this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with"}`
          : `${branch}: the batch worktree's HEAD after landing ${sha.slice(0, 7)} (${newHead.slice(0, 8)}) does not verify as the commit this call just made (expected parent ${expectedParentForThisCommit.slice(0, 8)}, tree ${preCommitTree.slice(0, 8)}) — refusing; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
      };
    }
    // Parent+tree never proves the MESSAGE wasn't forged; `verifyLoomTrailersExactAndReadable` audits the
    // WHOLE reserved namespace AND round-trips it through the same reader every other caller trusts.
    // Defense-in-depth for the tip (the amend below rewrites its message, so the final post-loop check is
    // authoritative); for non-tip (no amend) this IS the check.
    //
    // @decision 95940402 (round 3/4)
    const expectedTrailersAfterPlainCommit: Record<string, string> = isLast && deps.commitTrailers !== "off" ? { "Loom-Worker-Branch": branch } : {};
    const plainTrailerVerify = verifyLoomTrailersExactAndReadable(verifiedPlain.body ?? "", expectedTrailersAfterPlainCommit);
    if (!plainTrailerVerify.ok) {
      // @decision 45036494 — only "forged" aborts the batch; "displaced"/"unreadable" (a legitimate
      // commit-msg hook) fall through kept VERIFIED. PROVISIONAL here — the amend below rebuilds the
      // message, so the post-loop final check (not this one) decides this call's `trailerAdvisory`.
      if (plainTrailerVerify.kind === "forged") {
        return {
          ok: false, headMoved: true,
          reason: `${branch}: the batch worktree's HEAD after landing ${sha.slice(0, 7)} (${newHead.slice(0, 8)}) carries an unexpected Loom-* trailer — refusing; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
        };
      }
    }
    lastExpectedParent = expectedParentForThisCommit;
    lastExpectedTree = preCommitTree;
    currentHead = newHead;
    if (!isLast) continue;
    // Stamp `Loom-Worker-Base` + `Loom-Worker-PathSet` via a follow-up amend (card d62dad73 phase 2),
    // computed from the LANDED range (batchHeadBefore..the commit just created) — NOT from this branch's
    // own pre-landing diff, which can genuinely differ with no conflict involved (a clean rename-following
    // cherry-pick reproduced this; see the header doc's "WHY THE DIGEST IS COMPUTED FROM THE LANDED
    // RANGE..." section). `batchHeadBefore` is fixed for this whole call (captured once before the loop
    // above began), so this covers the branch's ENTIRE contribution regardless of commit count — for a
    // single-commit branch it's unconditionally identical to `sha^..sha` (phase 1's now-folded-away special
    // case); for a multi-commit branch it's exactly what {@link verifyPersistedPathSet} needs the explicit
    // `Loom-Worker-Base` trailer for, since its own `sha^..sha` would only span this last commit. Best-
    // effort, matching {@link mergeBranchLocked}'s own PathSet capture: a failure here just omits both
    // trailers (the commit above already landed and stays valid without them, degrading to the existing
    // `trailer-only` tier) rather than failing an otherwise-successful branch.
    // Card 5933734e: the whole Base/PathSet amend is skipped when `commitTrailers` is "off" — nothing to
    // stamp, nothing to verify; `pathSetStamp` already reads "disabled" from its init above.
    if (deps.commitTrailers !== "off") {
    let amendMessageFile: { dir: string; file: string } | undefined;
    try {
      // `currentHead` was just verified (above) to be this commit's own real sha — no need to re-query.
      // @decision ba4a3a35 — stamped into main's history, so the read proves it answered, as the solo path's does.
      const digest = await changedPathSetDigest({ raw: strictBatchRaw(repoPath, batchWorktreePath, timeoutMs, deps) } as unknown as Pick<SimpleGit, "raw">, batchHeadBefore, currentHead, timeoutMs);
      computedPathSetDigest = digest;
      const amendedMessage = `${finalMessage.replace(/\s+$/, "")}\nLoom-Worker-Base: ${batchHeadBefore}\nLoom-Worker-PathSet: ${digest}\n`;
      // @decision 75199847 — same -F switch as the plain commit above; a write failure here is treated
      // exactly like the amend command itself failing below (soft-degrade, never a candidate drop) — the
      // commit above already landed and stays valid without this best-effort follow-up stamp.
      amendMessageFile = await writeCommitMessageFile(amendedMessage, "loom-batch-commit-");
      // @decision 24c0bdba — kill-confirmed, same reasoning as the plain commit above.
      await killableCanonicalRaw(
        batchWorktreePath, ["commit", "--amend", "--cleanup=whitespace", "-F", amendMessageFile.file],
        timeoutMs, "git commit --amend (batch land, pathset)", deps.gitFactory, { ...nonInteractiveEnv(), ...identityEnv }, onTreeDeathSettled, repoPath,
      );
    } catch (e) {
      // @decision bde5d1fe — already quarantined at the re-check (nothing spawned, so no HEAD recovery to
      // attempt) — refuse directly, never re-raise.
      if (e instanceof RepoQuarantinedError) {
        return { ok: false, quarantined: true, reason: `${branch}: Loom-Worker-Base/PathSet amend for ${sha.slice(0, 7)} refused — canonical repo is quarantined: ${e.message}` };
      }
      // An unverified amend can still be alive, able to rewrite HEAD again later — never warn-and-continue
      // with an unverified sha, and never let the NEXT candidate's cherry-pick race it. Checked BEFORE the
      // HEAD-based recovery read below, which assumes the child is done mutating.
      //
      // @decision 24c0bdba (round 4, m-a) — fail CLOSED + QUARANTINE, same as every other mutating call.
      if (treeDeathUnconfirmed(e)) {
        raisedToken = enterMergeQuarantine(repoPath, branch, unconfirmedKillReason(`Loom-Worker-Base/PathSet amend for ${sha.slice(0, 7)} could not be confirmed dead after a kill`), deps.raisingOpId);
        return { ok: false, quarantined: true, reason: `${branch}: Loom-Worker-Base/PathSet amend for ${sha.slice(0, 7)}'s git process tree could not be confirmed dead after a kill — refusing further cleanup to avoid racing it; the batch worktree may need manual inspection: ${(e as Error).message}` };
      }
      // m2 (Code Review, card 24c0bdba): a hung post-commit hook can outlive this amend's own timeout
      // AFTER the ref already moved (mirroring mergeBranchLocked's own solo-path recovery) — re-verify
      // via HEAD rather than assuming a reported failure means the trailers never landed.
      let amendLanded = false;
      try {
        const headAfterAmendFailure = (await withTimeout(git.raw(["rev-parse", "HEAD"]), timeoutMs, "git rev-parse HEAD (batch land, post-amend-failure verify)")).trim();
        if (headAfterAmendFailure !== currentHead) {
          // @decision 868e0135 — `--end-of-options` before each `^`-suffixed sha: round-2 CR retracted the compound-suffix exemption this relied on.
          const [expectedParent, actualParent, body] = await Promise.all([
            withTimeout(git.raw(["rev-parse", "--verify", "--end-of-options", `${currentHead}^`]), timeoutMs, "git rev-parse (batch land, post-amend-failure verify parent)"),
            withTimeout(git.raw(["rev-parse", "--verify", "--end-of-options", `${headAfterAmendFailure}^`]), timeoutMs, "git rev-parse (batch land, post-amend-failure verify parent)"),
            // @decision 868e0135 — `--end-of-options` before `headAfterAmendFailure` (same measured reason as the original-message reads above).
            withTimeout(git.raw(["log", "-1", "--format=%B", "--end-of-options", headAfterAmendFailure]), timeoutMs, "git log -1 (batch land, post-amend-failure verify)"),
          ]);
          amendLanded = expectedParent.trim() === actualParent.trim() && parseLoomTrailerBlock(body)?.branch === branch;
          if (amendLanded) currentHead = headAfterAmendFailure;
        }
      } catch { /* unknown — treat as not landed, same as before */ }
      if (!amendLanded) {
        pathSetStamp = "failed";
        // eslint-disable-next-line no-console
        console.warn(`[git] landBranchCommitsIndividually: Loom-Worker-Base/PathSet capture failed for ${branch} — ` +
          `commit lands without either trailer: ${(e as Error).message}`);
      }
    } finally {
      if (amendMessageFile) cleanupCommitMessageFile(amendMessageFile.dir);
    }
    }
  }

  if (strippedTrailerCount > 0) {
    // eslint-disable-next-line no-console
    console.warn(`[git] landBranchCommitsIndividually: stripped a Claude-Session: trailer from ${strippedTrailerCount} ` +
      `of ${branch}'s own commit(s) before landing — this project's mainline commits don't carry harness attribution`);
  }
  if (strippedReservedLineCount > 0) {
    // eslint-disable-next-line no-console
    console.warn(`[git] landBranchCommitsIndividually: stripped ${strippedReservedLineCount} reserved Loom-* ` +
      `trailer line(s) from ${branch}'s own commit(s) before landing — a worker's own commit carried a line in Loom's reserved merge-trailer namespace`);
  }

  let landedSha: string;
  try {
    landedSha = (await withTimeout(git.raw(["rev-parse", "HEAD"]), timeoutMs, "git rev-parse HEAD (batch land, post-commit)")).trim();
  } catch (e) {
    // @decision 2968815c — same reasoning as the empty-stage probe's own catch above; every commit in
    // this branch already landed by this point (no rollback() call here — see the decision record).
    const finalReadFailure = describeGitFailure(e);
    return { ok: false, reason: `${branch}: landed but failed to read the result: ${canonicalFailureMessage(finalReadFailure, finalReadFailure.text)}` };
  }

  // @decision 95940402 — this `rev-parse HEAD` is the late re-read a racer can steer; verify `landedSha`
  // is this candidate's own last landing commit (parent+tree+trailers) before trusting it, and derive
  // `landedSubject` from the SAME verified read — never a second, independently-steerable bare HEAD call.
  const finalVerify = (lastExpectedParent !== undefined && lastExpectedTree !== undefined)
    ? await verifyCommitParentAndTree(git, timeoutMs, landedSha, lastExpectedParent, lastExpectedTree)
    : { ok: false as const, body: undefined as string | undefined };
  // The tip's reserved namespace must be EXACTLY the expected set AND round-trip through the reader;
  // `verifyLoomTrailersExactAndReadable` also rejects a duplicate, case variant, `Loom-Landed-Tip`, or
  // hidden-paragraph line, unlike a check that only reads parseLoomTrailerBlock's resolved fields.
  //
  // @decision 95940402 (round 3/4, Code Review 820ce6e3)
  // Card 5933734e: `{}` when trailers are off — the documented no-op shape of
  // `verifyLoomTrailersExactAndReadable` (nothing expected, nothing to round-trip); `verifyLoomNamespaceExact`
  // still REJECTS any reserved Loom-* line found, so a passing check here with trailers off is real proof
  // the commit carries zero reserved-namespace lines, never a vacuously-skipped check. With trailers off,
  // `pathSetStamp` is always "disabled" (the amend above never ran), so THIS check re-reads the SAME
  // commit the plain-commit check (~line 937, `plainTrailerVerify`) already verified — that earlier check
  // is the effective guard in this mode; this one is a no-op re-confirmation, not a second opportunity.
  const expectedFinalTrailers: Record<string, string> = deps.commitTrailers === "off" ? {} : { "Loom-Worker-Branch": branch };
  if (pathSetStamp === "stamped") {
    expectedFinalTrailers["Loom-Worker-Base"] = batchHeadBefore;
    if (computedPathSetDigest !== undefined) expectedFinalTrailers["Loom-Worker-PathSet"] = computedPathSetDigest;
  }
  const finalTrailerVerify = verifyLoomTrailersExactAndReadable(finalVerify.body ?? "", expectedFinalTrailers);
  // @decision 45036494 — only an identity mismatch or "forged" aborts the batch; "displaced"/
  // "unreadable" are kept VERIFIED with `trailerAdvisory` set. AUTHORITATIVE for the tip (reads the
  // message AFTER the Base/PathSet amend, unlike the earlier "plain" check).
  let trailerAdvisory: "displaced" | "unreadable" | undefined;
  if (!finalVerify.ok) {
    // @decision 37fd19c5 — same errorDetail-vs-genuine-mismatch branch as the "plain" check above,
    // including the non-refusal tamper-hint append (see that site's own comment for why).
    return {
      ok: false, headMoved: true,
      reason: finalVerify.errorDetail
        ? `${branch}: could not verify the batch worktree's final HEAD (${landedSha.slice(0, 8)}) as this landing's own commit — ${canonicalFailureMessage(finalVerify.errorDetail, finalVerify.errorDetail.text)}${finalVerify.errorDetail.refusal ? "" : " — this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with"}`
        : `${branch}: the batch worktree's final HEAD (${landedSha.slice(0, 8)}) does not verify as this landing's own commit${lastExpectedParent !== undefined && lastExpectedTree !== undefined ? ` (expected parent ${lastExpectedParent.slice(0, 8)}, tree ${lastExpectedTree.slice(0, 8)})` : ""} — refusing; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
    };
  }
  if (!finalTrailerVerify.ok) {
    if (finalTrailerVerify.kind === "forged") {
      return {
        ok: false, headMoved: true,
        reason: `${branch}: the batch worktree's final HEAD (${landedSha.slice(0, 8)}) carries an unexpected Loom-* trailer — refusing; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
      };
    }
    trailerAdvisory = finalTrailerVerify.kind;
  }
  // @decision 458028ae — no `.trim()`: it used JS's broad whitespace notion (not git's byte-narrow one),
  // so a landed subject that was genuinely non-blank content to git (e.g. a lone `\f`) read empty here,
  // which wrongly dropped an ALREADY-LANDED commit below and cascaded into a false batchHeadMoved.
  const landedSubject = (finalVerify.body ?? "").split(/\r?\n/)[0] ?? "";

  // @decision bc2240d7 (round 2, card f01c219d) — runs UNCONDITIONALLY (no `mergeShas.length > 0` gate):
  // the 3-way merge absorbs an ordinary rename-following cherry-pick (batch-merge-robustness.mjs (7e))
  // without mistaking it for a divergence. Do not reintroduce the gate without re-proving (7e) RED first.
  {
    const divergence = await landedTreeDivergesFromExpected(git, batchWorktreePath, batchHeadBefore, branchTip, landedSha, timeoutMs, { repoPath, gitFactory: deps.gitFactory });
    if (divergence.error !== undefined) {
      await rollback();
      // @decision 2968815c — divergence.error is already a describeGitFailure(e) result; route it
      // through canonicalFailureMessage, not a bare render, so a CanonicalGitRefusal's human guidance
      // survives here too (mirrors every other catch in this function).
      return fail({ ok: false, reason: `${branch}: failed to content-check the landed result against its reviewed tip ${branchTip.slice(0, 7)}: ${canonicalFailureMessage(divergence.error, divergence.error.text)}` });
    }
    if (divergence.conflict) {
      await rollback();
      return fail({
        ok: false, conflict: true,
        reason: `${branch}: a 3-way merge of the batch against its reviewed tip ${branchTip.slice(0, 7)} conflicts — resolve against main or an earlier branch already landed in this batch`,
      });
    }
    if (divergence.paths.length > 0) {
      await rollback();
      const shown = divergence.paths.slice(0, 5).join(", ");
      return fail({
        ok: false,
        reason: `${branch}: landed content diverges from the expected merge of its reviewed tip ${branchTip.slice(0, 7)} on ${divergence.paths.length} path(s) (${shown}${divergence.paths.length > 5 ? ", …" : ""}) — ` +
          "a merge commit in its range may have reverted content that a non-merge commit then re-landed; dropping this branch",
      });
    }
  }

  return { ok: true, sha: landedSha, subject: landedSubject, strippedTrailerCount, strippedReservedLineCount, pathSetStamp, branchTip, ...(trailerAdvisory ? { trailerAdvisory } : {}) };
}

/**
 * Earliest author date (epoch ms) among ONE candidate branch's own commits — the range that would land,
 * `merge-base(baseSha, branch)..branch` — used ONLY to ORDER branches for landing (card 4763432b). Never
 * used to reorder commits WITHIN a branch; see this file's header doc's "HONEST LIMIT" and
 * {@link sortCandidatesByEarliestAuthorDate}'s own doc for why a sort here can only ever be "branches land
 * oldest-first", never "commits are chronological".
 *
 * Returns `undefined` when the branch's own landing range can't be resolved (an unresolvable branch ref,
 * or nothing new to land — `mergeBase === branchTip`, the same noop condition
 * {@link landBranchCommitsIndividually} checks independently). A candidate in that state is about to be
 * dropped or classified as a noop by the real landing pass for the identical reason, so its sort position
 * is immaterial — the caller sorts it to the END rather than guessing at a date that doesn't exist.
 */
async function earliestAuthorDateMs(
  git: Pick<SimpleGit, "raw">, baseSha: string, branch: string, timeoutMs: number,
): Promise<number | undefined> {
  let branchTip: string;
  try {
    branchTip = (await withTimeout(
      git.raw(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]), timeoutMs, "git rev-parse branch (batch sort)",
    )).trim();
  } catch {
    return undefined;
  }
  let mergeBase: string;
  try {
    // @decision 868e0135 — `--end-of-options` right after "merge-base" (same reason as batch land's own merge-base call above).
    mergeBase = (await withTimeout(
      git.raw(["merge-base", "--end-of-options", baseSha, branchTip]), timeoutMs, "git merge-base (batch sort)",
    )).trim();
  } catch {
    return undefined;
  }
  if (mergeBase === branchTip) return undefined; // nothing new to land — sort position is immaterial
  let out: string;
  try {
    // @decision 868e0135 — `--format` moved BEFORE the range, with `--end-of-options` immediately before
    // it (now last): MEASURED, the range-first order swallows a later `--end-of-options`-guarded flag.
    out = await withTimeout(
      git.raw(["log", "--format=%aI", "--end-of-options", `${mergeBase}..${branchTip}`]), timeoutMs, "git log (batch sort, author dates)",
    );
  } catch {
    return undefined;
  }
  const dates = out.split("\n").map((s) => s.trim()).filter(Boolean).map((s) => Date.parse(s)).filter((n) => !Number.isNaN(n));
  return dates.length > 0 ? Math.min(...dates) : undefined;
}

/**
 * Sort `candidates` by each branch's own {@link earliestAuthorDateMs} (ascending — oldest work first),
 * against `baseSha` (the batch worktree's HEAD BEFORE any candidate has landed — always the un-mutated
 * starting point, never re-derived per candidate, so every branch's earliest-date is measured against the
 * SAME reference regardless of where it ends up in the sorted order). A candidate whose date can't be
 * resolved (see {@link earliestAuthorDateMs}) sorts LAST; ties (including two unresolved candidates) keep
 * their ORIGINAL relative order via an explicit index tie-break (never relying on `Array.prototype.sort`'s
 * stability alone to document that guarantee at the call site).
 *
 * ⚠️ **Card 4763432b's own "HONEST LIMIT":** this guarantees "branches land oldest-first", NEVER "commits
 * are chronological" — branches are worked in parallel, so two branches' own author-date RANGES can
 * overlap, and keeping each branch's commits contiguous (a hard invariant this function's caller relies
 * on — see this file's header doc) makes strict global chronological ordering impossible whenever they do.
 */
async function sortCandidatesByEarliestAuthorDate(
  git: Pick<SimpleGit, "raw">, baseSha: string, candidates: BatchCandidate[], timeoutMs: number,
): Promise<BatchCandidate[]> {
  const dated: Array<{ candidate: BatchCandidate; dateMs: number; index: number }> = [];
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const dateMs = (await earliestAuthorDateMs(git, baseSha, candidate.branch, timeoutMs)) ?? Number.POSITIVE_INFINITY;
    dated.push({ candidate, dateMs, index });
  }
  dated.sort((a, b) => (a.dateMs !== b.dateMs ? a.dateMs - b.dateMs : a.index - b.index));
  return dated.map((d) => d.candidate);
}

/**
 * Land each candidate branch's OWN commits, individually, onto `batchWorktreePath`, IN ORDER — each
 * branch's commits land on top of the previous branch's, so a later candidate's diff is computed against a
 * tree that already contains every earlier LANDED candidate's content (this is what makes the batch's
 * single gate a real test of the combined tree, not an approximation of it). See
 * {@link landBranchCommitsIndividually} for the per-branch mechanism (cherry-pick, not squash — card
 * 6801c0a1) and this file's own header doc for why.
 *
 * @decision 4763432b — landing order is `candidates` sorted oldest-author-date-first (see
 * {@link sortCandidatesByEarliestAuthorDate}), never caller-supplied order; branches never reorder their
 * own commits, and ties break on original index, never assumed `Array.prototype.sort` stability alone.
 *
 * A candidate that won't land cleanly (a real conflict on any of its own commits against an earlier
 * candidate in this same batch, or any other cherry-pick/commit failure) is DROPPED — recorded with its
 * reason and the loop continues with the rest. This never throws and never aborts the batch: assembly
 * failure is a per-branch outcome, not a batch-wide one (owner directive — "drop, don't fail", see this
 * file's own header doc).
 */
export async function assembleBatchBranches(
  repoPath: string, batchWorktreePath: string, candidates: BatchCandidate[], deps: BatchGitDeps = {},
  // @decision 043d83d2 (S1) — appended, optional: when the caller (`runBatchedMerge`) knows the batch's
  // own cut point, pass it so a HEAD swap BEFORE any candidate lands is caught here too, not just between
  // candidates. `undefined` (every direct test caller) skips this one check — unchanged behavior.
  baseMainSha?: string,
): Promise<BatchAssembleResult> {
  const landed: BatchLandedBranch[] = [];
  const dropped: BatchDroppedBranch[] = [];
  // @decision 3a5c5d4a (round 5) — resolves repoPath's own toplevel via the durable commondir-trust pin
  // (never a bare path, and never re-derived by a per-call walk) — this read decides `batchHeadMoved`
  // (043d83d2), so it is tamper-decisive and must be as trustworthy as the gate read it feeds.
  const { git: sortGit, timeoutMs: sortTimeoutMs } = boundedGit(batchWorktreePath, { ...deps, trustedMainRoot: defaultTrustedMainRoot(repoPath) });
  // @decision 043d83d2 (S1/S2) — `hasBase`: a NON-EMPTY `baseMainSha`. Empty (both caller mainline reads
  // failed) is treated as "not supplied" — nothing trustworthy to check, so skip rather than manufacture
  // a false "tampered" refusal from an unrelated, already-degenerate read failure.
  const hasBase = baseMainSha !== undefined && baseMainSha !== "";
  let initialHeadRead: string | undefined;
  try {
    initialHeadRead = (await withTimeout(
      sortGit.raw(["rev-parse", "HEAD"]), sortTimeoutMs, "git rev-parse HEAD (batch sort, initial)",
    )).trim();
  } catch {
    initialHeadRead = undefined; // extremely unlikely (the worktree was just cut) — see the hasBase branch below
  }
  // @decision 043d83d2 (S2) — covers BOTH failure shapes with their OWN wording (never "tampered" for a
  // read failure — a weaker claim). Distinct from the per-candidate chain check below, which only ever
  // sees a mismatch starting from the SECOND candidate onward.
  if (hasBase && initialHeadRead === undefined) {
    return {
      landed, dropped, headMoved: true, assembledTipSha: baseMainSha,
      headMovedReason: `could not read the batch worktree's HEAD before any candidate has landed (expected it to match the batch's own cut point ${baseMainSha!.slice(0, 8)}) — refusing before assembly even starts`,
    };
  }
  if (hasBase && initialHeadRead !== baseMainSha) {
    return {
      landed, dropped, headMoved: true, assembledTipSha: baseMainSha,
      headMovedReason: `the batch worktree's HEAD (${initialHeadRead!.slice(0, 8)}) does not match the batch's own cut point (${baseMainSha!.slice(0, 8)}) before any candidate has landed — refusing before assembly even starts; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
    };
  }
  // @decision 043d83d2 (S2) — seed from the TRUSTED `baseMainSha` (verified above), never the fresh read
  // alone: threads a real value into the FIRST candidate's own `expectedHeadBefore`, closing the gap
  // where a read failure used to silently skip that candidate's chain check entirely.
  const initialHead = hasBase ? baseMainSha : initialHeadRead;
  const orderedCandidates = initialHead
    ? await sortCandidatesByEarliestAuthorDate(sortGit, initialHead, candidates, sortTimeoutMs)
    : candidates;
  // @decision 043d83d2 — track the assembled tip from this loop's OWN landing results; never re-derive it
  // by a LATER `rev-parse HEAD` against the worker-writable worktree ref (a mutable pointer a sibling
  // worker can move during the gate/queue window, landing an ungated commit on canonical main).
  let assembledTipSha = initialHead;
  for (const cWithTip of orderedCandidates) {
    const { tip: pinnedTip, ...c } = cWithTip;
    // @decision 043d83d2 (S1) — `assembledTipSha` (this loop's own running tip) is what THIS candidate's
    // own fresh `batchHeadBefore` read must match; a reset/move between two candidates is caught here.
    const r = await landBranchCommitsIndividually(repoPath, batchWorktreePath, c.branch, deps, pinnedTip, c.cutBaseSha, assembledTipSha);
    if (!r.ok) {
      // @decision 043d83d2 (NIT) — checked BEFORE pushing to `dropped`: a worker-writable-ref fact, not
      // about this candidate's own content, must never read as a per-candidate drop (the caller would
      // file a `batch_merge_dropped` event for a candidate never handed to a solo confirm).
      if (r.headMoved) return { landed, dropped, headMoved: true, headMovedReason: r.reason, assembledTipSha };
      // @decision cb762c4b — behind `quarantined`, ahead of `rollbackUnverified`: a rollback the same refusal
      // blocked must not start per-candidate fallbacks. Not a drop: it is no fact about this candidate.
      if (r.canonicalTrustRefusal && !r.quarantined) return { landed, dropped, canonicalTrustRefusal: true, canonicalTrustReason: r.reason, assembledTipSha };
      dropped.push({ ...c, reason: r.reason ?? "batch land failed", conflict: !!r.conflict });
      // A quarantining candidate STOPS assembly outright, never just a per-candidate drop: an unconfirmed
      // tree-kill means the canonical repo itself may still be under mutation, so nothing already landed
      // in this batch worktree can be trusted to gate/ff safely, and no FURTHER candidate should be
      // attempted against it either.
      //
      // @decision 24c0bdba (round 4)
      if (r.quarantined) return { landed, dropped, quarantined: true, assembledTipSha };
      // @decision 0d372516 — same stop-the-whole-batch treatment, but NEVER folded into `quarantined`:
      // the mess here is confined to this one batch worktree, not the canonical repo (see
      // LandResult.rollbackUnverified's own doc) — the caller still falls back to per-candidate solo.
      if (r.rollbackUnverified) return { landed, dropped, rollbackUnverified: true, assembledTipSha };
      continue;
    }
    if (r.noop) {
      if (r.emptyKind === "ALREADY_MERGED" && r.sha) {
        landed.push({ ...c, sha: r.sha, subject: r.subject ?? (c.taskTitle ?? c.branch), noop: true, assembledTip: r.branchTip });
      } else {
        // STAGE_EMPTY_RETRY (or an ALREADY_MERGED with no resolvable sha) — genuinely nothing this batch
        // can prove either way; let the individual fallback path (today's confirmWorkerMerge, which has
        // its own idempotency handling for this exact classification) sort it out rather than guessing here.
        dropped.push({ ...c, reason: `empty diff (${r.emptyKind ?? "unknown"}) — nothing to land` });
      }
      // noop: nothing new committed — assembledTipSha stays exactly where it already was.
      continue;
    }
    if (!r.sha || !r.subject) {
      dropped.push({ ...c, reason: "batch land reported ok with no sha/subject" });
      continue;
    }
    landed.push({ ...c, sha: r.sha, subject: r.subject, strippedTrailerCount: r.strippedTrailerCount, strippedReservedLineCount: r.strippedReservedLineCount, pathSetStamp: r.pathSetStamp, assembledTip: r.branchTip, ...(r.trailerAdvisory ? { trailerAdvisory: r.trailerAdvisory } : {}) });
    assembledTipSha = r.sha;
  }
  return { landed, dropped, assembledTipSha };
}

export interface FastForwardResult {
  ok: boolean;
  /** True iff the refusal is SPECIFICALLY because canonical main moved since the batch was cut (the
   *  forfeit condition, DoD-5) — distinct from an ordinary fast-forward failure (e.g. a dirty canonical
   *  working tree), which the caller should NOT classify as a forfeit. */
  forfeited?: boolean;
  reason?: string;
  currentMainSha?: string;
  /** TYPED (round 4) — true iff refused because the canonical repo is QUARANTINED. Distinct from every
   *  other refusal here: the caller must NOT treat this as an ordinary "fall back to per-branch re-gate"
   *  outcome (that would be a further canonical-mutating attempt against a quarantined repo) — abort and
   *  leave the batch worktree for a human, exactly like an assembly-time quarantine. */
  quarantined?: boolean;
  /** Card b801bad0 — true iff refused because the canonical checkout is not on the expected mainline
   *  branch, either BEFORE the fast-forward (a checkout diverted the repo while this batch's gate was
   *  running) or AFTER it (the `--ff-only` landed, but not on the branch this batch believes it advanced) —
   *  before the fast-forward it needs the caller's `expectedBaseBranch` (see {@link BatchGitDeps}); after it,
   *  the branch read at the start stands in where the caller passed none. Distinct from
   *  `forfeited`: the sha-forfeit check alone cannot see a same-commit branch divert. */
  branchDiverted?: boolean;
  /** Card b801bad0 (fix round, Code Review MINOR 2) — true iff the POST-ff RE-READ itself could not be
   *  completed (e.g. a transient timeout) after an apparently-successful `--ff-only`. Distinct from a
   *  CONFIRMED `branchDiverted`: a failed re-read proves nothing either way — the `--ff-only` call itself
   *  did not throw, so the landing most likely DID happen, it just could not be verified. The caller must
   *  treat this like `branchDiverted` for the purpose of NOT running a per-candidate fallback (a fallback
   *  squash risks a second, divergent landing on top of content that's probably already on main), but
   *  should record and surface it as a DISTINCT, less alarming outcome — a human can confirm with a plain
   *  `git log` rather than treating it as a confirmed security-relevant divert. */
  unverified?: boolean;
  /** Card b801bad0 (fix round) — the branch canonical was actually found checked out on when a
   *  `branchDiverted` outcome was detected (pre- or post-ff); `null` when detached. Absent (never) on
   *  `unverified`, since that outcome is specifically the case where this could not be read. Lets the
   *  caller's durable event/typed field name both sides of the divert without re-parsing `reason` text. */
  observedBranch?: string | null;
  /** @decision b4080777 — true iff it cannot be told that NONE of the batch is on the mainline. Never write a
   *  "landing aborted" event for it: that blocks the content-match attribution that resolves it later. */
  mayHaveLanded?: boolean;
  /** The expected branch: `expectedBaseBranch`, else the one read at the start. Absent after a detached start. */
  mainline?: string;
  /** @decision cb762c4b — a fast-forward that failed and left something not as it was: a path left behind or
   *  never looked at, or a moved file that is not the landing's version (`reason` says which). */
  residuePossible?: boolean;
  /** @decision 62c4953a — same posture as `quarantined`: a real `.git/index.lock` was already present,
   *  nothing ran, never a "fall back to per-branch re-gate" case. */
  indexLockPresent?: boolean;
  /** @decision 57f9cdd9 — the `--ff-only` call threw a structural `CanonicalGitRefusal`; same no-fallback
   *  posture as `quarantined`/`indexLockPresent`, caller classifies it never-cached. */
  canonicalTrustRefusal?: boolean;
  /** @decision cb762c4b — the owner has a git operation or unmerged files open in the canonical checkout:
   *  nothing ran, never a per-branch fallback. */
  operationOpen?: boolean;
}

/**
 * Advance canonical main to `targetSha` — but ONLY if canonical HEAD is still exactly `expectedBaseSha`,
 * the sha the batch worktree was cut from. This is the forfeit check (card dbc6f660 DoD-5): if main
 * advanced while the batch's single gate was running, that gate never validated main's real current tree,
 * so this refuses rather than fast-forwarding past unverified state. Canonical repo is left COMPLETELY
 * untouched on every refusal path — the caller falls back to gating every originally-batched branch
 * individually (today's behavior), exactly as if batching had never been attempted.
 *
 * The forfeit-check read + the `--ff-only` merge both run INSIDE `withCanonicalIndexLock` (round 6,
 * BLOCKER 1 — this call used to take no lock at all): a genuinely independent entry point from
 * `runBatchedMerge`'s own quarantine check — the gate this function's caller runs between assembly and
 * this call can take many minutes, long enough for a quarantine to be raised by an entirely separate op in
 * the meantime — and the lock's own quarantine check now covers that case for free, so this function no
 * longer re-derives its own copy.
 */
export async function fastForwardCanonicalMain(
  repoPath: string, expectedBaseSha: string, targetSha: string, deps: BatchGitDeps = {},
): Promise<FastForwardResult> {
  // @decision 87a3c87e — same vault-auto-commit pause bracket as the solo squash path (mergeBranch,
  // git/worktrees.ts).
  // @decision 6e6b342d — pause/resume now live INSIDE the lock callback (taken at admission, resumed in
  // this callback's own `finally`), never before `withCanonicalIndexLock` is admitted.
  /** The branch the checkout was expected on, handed back so that every text names the one that was compared. */
  let mainline: string | undefined;
  try {
    const result = await withCanonicalIndexLock(repoPath, async (): Promise<FastForwardResult> => {
      const pauseToken = pauseVaultAutoCommit(repoPath);
      try {
        // @decision cb762c4b — FIRST: an operation the owner has open there refuses the whole fast-forward.
        const open = await canonicalOpenOperation(repoPath, { timeoutMs: deps.timeoutMs, gitFactory: deps.gitFactory });
        if (open) return { ok: false, mayHaveLanded: false, ...(open.trustRefusal ? { canonicalTrustRefusal: true } : { operationOpen: true }), reason: open.reason };
        const { git, timeoutMs } = boundedGit(repoPath, deps);
        // @decision b801bad0 — ONE spawn for BOTH the forfeit sha-check and (when pinned) the branch divert
        // pre-check: `readHeadShaAndBranch` (git/mainline-watch.ts), not two separate rev-parse/symbolic-ref
        // calls — see that function's own doc for the exact invocation and why flag order matters here.
        // @decision 57f9cdd9 — `readHeadShaAndBranch` swallows ANY raw error to `null` (its own "never
        // throws" contract); without `onRawError` a structural CanonicalGitRefusal here was indistinguishable
        // from an ordinary read failure, so the --ff-only arm below was never reached for it.
        let preFfRefusal: ReturnType<typeof describeGitFailure> | undefined;
        const entry = await readHeadShaAndBranch(
          git, timeoutMs, "git rev-parse HEAD + symbolic-full-name HEAD (canonical, batch fast-forward check)",
          (e) => { preFfRefusal = describeGitFailure(e); },
        );
        if (!entry) {
          if (preFfRefusal?.refusal) {
            return { ok: false, mayHaveLanded: false, canonicalTrustRefusal: true, reason: canonicalFailureMessage(preFfRefusal, preFfRefusal.text) };
          }
          return { ok: false, reason: "failed to read canonical HEAD (and checked-out branch)" };
        }
        const currentMainSha = entry.sha;
        if (currentMainSha !== expectedBaseSha) {
          return {
            ok: false, forfeited: true, currentMainSha,
            reason: `canonical main advanced (now ${currentMainSha}) since this batch was cut from ${expectedBaseSha} — this batch's gate never validated main's current tree; falling back to a per-branch re-gate`,
          };
        }
        // Pin the checked-out BRANCH too, not just the sha: a same-commit checkout divert (e.g.
        // GitWriter.createBranch()) defeats the sha-only forfeit check above. Optional: a caller passing no
        // `expectedBaseBranch` gets the sha check only HERE; after the fast-forward `mainline` below is expected.
        if (deps.expectedBaseBranch !== undefined && entry.branch !== deps.expectedBaseBranch) {
          return {
            ok: false, branchDiverted: true, observedBranch: entry.branch,
            // Card b801bad0 (fix round 3) — NEVER "falling back to a per-branch re-gate" here: unlike an
            // ordinary forfeit (above), a branchDiverted refusal runs NO per-candidate fallback at all (the
            // solo path pins only a sha, never a branch, and would risk landing onto this same stray branch)
            // — see the caller's own `result.branchDiverted` handling, sessions/service.ts.
            // Card ba663984 — name BOTH remedies, mirroring the solo squash path's identical pre-squash
            // refusal wording (`requireCanonicalHead`'s branch check, git/worktrees.ts): restore the checkout,
            // or — if the observed branch is actually a deliberate mainline rename — reset the project's
            // mainline baseline via the human-only route (2a6a292a).
            reason: `canonical repo is checked out on "${entry.branch ?? "(detached)"}", not the expected mainline branch "${deps.expectedBaseBranch}" — something diverted the checkout since this batch was cut. If this switch was deliberate, a manager declares it with \`project_checkout_branch\` (switch to an existing branch, or \`create:true\` for a new one; pass \`repoKey\` on a multi-repo project) — a raw \`git checkout\`/\`git branch -m\` is never adopted. Otherwise, check out "${deps.expectedBaseBranch}" again (with \`git -c submodule.recurse=false\`) in the canonical repo and re-confirm; if "${entry.branch ?? "(detached)"}" is actually a deliberate mainline rename, ask the owner to re-adopt the current head on the Git page, which resets this project's mainline baseline first (POST /api/projects/:id/mainline-watermark/reset, loopback, human-only — needs the daemon's loopback bearer credential, see \`loom open\` to obtain it, and, on a multi-repo project, a {"repoKey": "<key>"} body; it defaults to the primary repo).`,
          };
        }
        if (targetSha === expectedBaseSha) return { ok: true }; // nothing landed on top — no-op fast-forward
        // @decision b4080777 — the branch to find again afterwards: the caller's, else the one read just now
        // (a detached start names none).
        mainline = deps.expectedBaseBranch ?? entry.branch ?? undefined;
        const read = (args: string[]) => withTimeout(git.raw(args), timeoutMs, `git ${args[0]} (canonical, batch fast-forward)`);
        // `--no-renames`: a staged rename would otherwise list only its new name.
        // `-z`: without it git quotes a name like `ä.txt`, which then matches no path it is compared with.
        const stagedNow = async (raw: (args: string[]) => Promise<string> = read) => (await raw(["diff", "--cached", "--name-only", "--no-renames", "-z", "--end-of-options", "HEAD"])).split("\0").filter(Boolean);
        // @decision ba4a3a35 — every read that says what a landing may overwrite or take back proves it answered.
        const strict = (args: string[]) => strictBatchRaw(repoPath, repoPath, timeoutMs, deps)(args);
        let strategy: MergeStrategy;
        let mergeOptionArgs: string[];
        /** The owner's own staged files: a fast-forward keeps them, so only NEW ones count afterwards. */
        let stagedBefore: Set<string>;
        /** The repository's top folder, and a git that reads paths from there. */
        const root = defaultTrustedMainRoot(repoPath);
        const readAtRoot = (args: string[]) => read(["-C", root, ...args]);
        const strictAtRoot = (args: string[]) => strict(["-C", root, ...args]);
        let note: LandingNote;
        try {
          strategy = mergeStrategy(await mergeSupport(read, !deps.gitFactory));
          const current = entry.branch ?? await checkedOutBranch(read);
          const blanked = await emptiedMergeOptions(read, current);
          if (!blanked.ok) return { ok: false, mayHaveLanded: false, reason: `${blanked.reason}; nothing was changed` };
          mergeOptionArgs = blanked.args;
          stagedBefore = new Set(await stagedNow(strict));
          const blocks = await findOwnerBlocks(strictAtRoot, root, expectedBaseSha, targetSha, stagedBefore);
          if (blocks.length > 0) {
            // A staged path may be what a crashed landing of Loom's own left: the solo refusal's words, never "the owner has".
            const staged = blocks.filter((b) => b.kind === "staged").map((b) => b.path);
            const others = blocks.filter((b) => b.kind !== "staged");
            const reason = [
              ...(staged.length > 0 ? [stagedCanonicalDirtRefusalMessage("this batch", formatPaths(staged), staged, true)] : []),
              ...(others.length > 0 ? [describeOwnerBlocks(others)] : []),
            ].join(" ");
            return { ok: false, mayHaveLanded: false, reason };
          }
          note = await noteBeforeLanding(readAtRoot, root, expectedBaseSha, targetSha, stagedBefore, strictAtRoot);
        } catch (e) {
          const failure = describeGitFailure(e);
          return { ok: false, mayHaveLanded: false, ...(failure.refusal ? { canonicalTrustRefusal: true } : {}), reason: `could not read the canonical checkout before the fast-forward, so nothing was changed: ${canonicalFailureMessage(failure, failure.text)}` };
        }
        // @decision bde5d1fe (item 2) — kill-confirmed, same helper + quarantine treatment as the solo
        // squash commit (mergeBranchLocked): a bare withTimeout here abandoned an orphaned ff-only/post-merge
        // hook child on timeout, exactly the race 24c0bdba closed everywhere else on this path.
        let raisedToken: string | undefined;
        const onTreeDeathSettled = (confirmed: boolean): void => {
          if (confirmed && raisedToken) clearMergeQuarantineByToken(repoPath, raisedToken);
        };
        // @decision b801bad0 — verify the LANDED RESULT after an apparently-successful ff-only (ONE spawn,
        // same helper as above); refuse on a mismatch rather than report ok:true. The branch comparison needs
        // `mainline` (none after a detached start).
        // @decision cb762c4b — ALWAYS check where the fast-forward ended and what it left staged: an option or
        // hook can make it write something else and still exit 0. Nothing is reset here: say what is there.
        const verifyLanded = async (): Promise<FastForwardResult> => {
          const post = await readHeadShaAndBranch(git, timeoutMs, "git rev-parse HEAD + symbolic-full-name HEAD (canonical, post-ff verify)");
          // Card b801bad0 (fix round, Code Review MINOR 2) — a failed RE-READ is NOT a confirmed divert: the
          // `--ff-only` call above did not throw, so the landing most likely happened and this is only a
          // verification failure. Typed distinctly (`unverified`, never `branchDiverted`) so the caller can
          // treat it as "probably landed, could not confirm" rather than a security-relevant divert.
          if (!post) return { ok: false, unverified: true, mayHaveLanded: true, reason: "fast-forward appeared to succeed but canonical HEAD (and checked-out branch) could not be re-read to verify — the landing likely happened but could not be confirmed" };
          let staged: string[];
          try {
            // @decision ba4a3a35 — strict: a dead list would call a checkout a hook staged into "clean".
            staged = (await stagedNow(strict)).filter((p) => !stagedBefore.has(p));
          } catch (e) {
            return { ok: false, unverified: true, mayHaveLanded: true, reason: `fast-forward appeared to succeed but what it left staged in the canonical checkout could not be read: ${(e as Error).message}` };
          }
          const stagedText = staged.length === 0 ? "nothing new is staged there" : `newly staged there and left as it is: ${formatPaths(staged)}`;
          if (post.sha !== targetSha) {
            // Card b4080777 (Round 2) — `mayHaveLanded:true`: the `--ff-only` call itself did not throw, so OUR content
            // was placed on main at that instant; this mismatch means something ELSE advanced main further
            // before this re-read, not that our own landing never happened.
            return { ok: false, branchDiverted: true, observedBranch: post.branch, mayHaveLanded: true, reason: `fast-forward appeared to succeed but canonical HEAD reads ${post.sha}, not the expected ${targetSha} — refusing to report success; ${stagedText}` };
          }
          if (mainline !== undefined && post.branch !== mainline) {
            // Card ba663984 — same two-remedy wording as the pre-ff refusal above.
            // @decision b4080777 — `mayHaveLanded`: HEAD is at the target, so only WHICH branch moved is unknown (a hook
            // that branches there after the fast-forward leaves the mainline at the target).
            return { ok: false, branchDiverted: true, observedBranch: post.branch, mayHaveLanded: true, reason: `fast-forward landed on "${post.branch ?? "(detached)"}", not the expected mainline branch "${mainline}" — refusing to report success. If this switch was deliberate, a manager declares it with \`project_checkout_branch\` (switch to an existing branch, or \`create:true\` for a new one; pass \`repoKey\` on a multi-repo project) — a raw \`git checkout\`/\`git branch -m\` is never adopted. Otherwise, restore the canonical checkout to "${mainline}" (with \`git -c submodule.recurse=false\`) before any worker_merge_confirm; if "${post.branch ?? "(detached)"}" is actually a deliberate mainline rename, ask the owner to re-adopt the current head on the Git page, which resets this project's mainline baseline via POST /api/projects/:id/mainline-watermark/reset (loopback, human-only — needs the daemon's loopback bearer credential, see \`loom open\` to obtain it, and, on a multi-repo project, a {"repoKey": "<key>"} body; it defaults to the primary repo) first.${staged.length > 0 ? ` In that checkout ${stagedText}.` : ""}` };
          }
          if (staged.length > 0) return { ok: false, unverified: true, mayHaveLanded: true, reason: `fast-forward moved canonical main to ${targetSha} but left the checkout not clean: ${stagedText}` };
          return { ok: true };
        };
        try {
          await killableCanonicalRaw(
            repoPath, fastForwardArgs(strategy, targetSha), timeoutMs, "git merge --ff-only (canonical, batch fast-forward)",
            deps.gitFactory, nonInteractiveEnv(), onTreeDeathSettled, repoPath, mergeOptionArgs,
          );
        } catch (e) {
          if (e instanceof RepoQuarantinedError) return { ok: false, quarantined: true, reason: `fast-forward refused — canonical repo is quarantined: ${e.message}` };
          if (treeDeathUnconfirmed(e)) {
            const writes = landingWrites(note, formatPaths);
            raisedToken = enterMergeQuarantine(repoPath, "(batch fast-forward)", unconfirmedKillReason(`fast-forward merge could not be confirmed dead after a kill; ${writes}`), deps.raisingOpId);
            // @decision d8bb2074 — no HEAD re-read here (an unconfirmed kill means "touch nothing else");
            // name the already-known target sha so a reader knows main may already be there, not just stalled.
            // @decision b4080777 — `mayHaveLanded:true`: main may already be at `targetSha` if it landed
            // before the kill — never a confirmed non-landing.
            return { ok: false, quarantined: true, mayHaveLanded: true, reason: `fast-forward merge's git process tree could not be confirmed dead after a kill — refusing further cleanup to avoid racing it (canonical main may already be at ${targetSha} if the merge itself landed before the kill); canonical repo may need manual inspection: ${(e as Error).message}; ${writes}` };
          }
          // @decision 3a5c5d4a — a CanonicalGitRefusal is thrown BEFORE any git process runs: nothing
          // was mutated and a HEAD re-read would be refused the identical way (same repoPath, same
          // commondir check) — never fall through to it, and never report mayHaveLanded:true here.
          const ffFailure = describeGitFailure(e);
          if (ffFailure.refusal) {
            // @decision 57f9cdd9 — never the cacheable generic fallthrough; same reasoning as the solo
            // path's union-merge sites.
            return { ok: false, mayHaveLanded: false, canonicalTrustRefusal: true, reason: canonicalFailureMessage(ffFailure, ffFailure.text) };
          }
          // A hung post-merge hook can outlive the timeout AFTER HEAD already moved — re-verify before
          // reporting a false failure (mirrors mergeBranchLocked's own post-commit-failure HEAD re-read).
          let headAfterFailure: string | undefined;
          let headReadFailed = false;
          // @decision ba4a3a35 — this decides whether anything is taken back: an object id and, where a mainline
          // branch is known, the checked-out branch, or "could not be read".
          const headNow = async (): Promise<{ sha: string; branch?: string | null }> => {
            const what = "git rev-parse HEAD (canonical, post-ff-failure verify)";
            if (mainline !== undefined) {
              // @decision 027bad41 — a timeout or a refusal comes through as itself, so it is never asked again.
              let raw: { error: unknown } | undefined;
              const both = await readHeadShaAndBranch(git, timeoutMs, what, (error) => { raw = { error }; });
              if (raw) throw raw.error;
              if (!both) throw new GitUnansweredError("where the canonical checkout stands");
              return both;
            }
            const sha = (await withTimeout(git.raw(["rev-parse", "HEAD"]), timeoutMs, what)).trim();
            if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new GitUnansweredError("where the canonical checkout stands");
            return { sha };
          };
          const at = await askOnceMore(headNow).catch(() => undefined);
          headAfterFailure = at?.sha;
          headReadFailed = at === undefined; // unknown — fall through to the ordinary failure below
          if (headAfterFailure === targetSha) return await verifyLanded();
          // @decision b4080777 — on another branch HEAD says nothing about the mainline: not known, nothing cleaned.
          const elsewhere = at !== undefined && mainline !== undefined && at.branch !== mainline;
          // @decision b4080777 — "not landed" ONLY for a HEAD that was read, on the expected branch, exactly at the base.
          //
          // A fast-forward that stops part-way leaves files written with HEAD unmoved: take them back, with the
          // one cleanup (git/landing-undo.ts).
          let undone = "";
          let quarantinedByCleanup = false;
          let residuePossible = false;
          let mayHaveLanded = headReadFailed;
          if (headReadFailed) { undone = "whether the fast-forward moved main could not be read, so nothing was cleaned there"; residuePossible = true; }
          else if (elsewhere) {
            mayHaveLanded = residuePossible = true;
            undone = `the main checkout is checked out on "${at?.branch ?? "(detached)"}", not the expected mainline branch "${mainline}", so whether the batch is on the mainline is not known and nothing was cleaned there; the owner has to put the checkout back on "${mainline}" before any worker_merge_confirm`;
          }
          else if (headAfterFailure !== expectedBaseSha) {
            // No look at what HEAD holds: a hook or the owner may have rewritten the batch, and the base with it.
            mayHaveLanded = residuePossible = true;
            undone = "main is not where the fast-forward started, so whether the batch is there is not known; nothing was cleaned there";
          }
          if (headAfterFailure === expectedBaseSha && !elsewhere) {
            const open = await canonicalOpenOperation(repoPath, { timeoutMs: deps.timeoutMs, gitFactory: deps.gitFactory });
            if (open) { undone = `not cleaned: ${open.reason}`; residuePossible = true; }
            else {
              try {
                const write = (args: string[], config: string[]) => killableCanonicalRaw(root, args, Math.max(timeoutMs, GIT_OP_TIMEOUT_MS), `git ${args[0]} (canonical, landing cleanup)`, deps.gitFactory, nonInteractiveEnv(), onTreeDeathSettled, repoPath, config);
                const openOperation = async () => (await canonicalOpenOperation(repoPath, { timeoutMs: deps.timeoutMs, gitFactory: deps.gitFactory }))?.reason;
                const result = await takeBackLanding({ read: readAtRoot, strict: strictAtRoot, root, write, names: formatPaths, openOperation }, note, false);
                undone = result.movedAside ? `${result.said}; ${result.movedAside}` : result.said;
                residuePossible = result.left.length > 0 || result.stopped !== undefined || note.unreadableName || !!result.movedAside;
                if (result.stopped !== undefined) {
                  undone = `the cleanup stopped: ${(result.stopped as Error).message}${undone ? `; ${undone}` : ""}`;
                  quarantinedByCleanup = result.stopped instanceof RepoQuarantinedError;
                  if (!quarantinedByCleanup && !treeDeathUnconfirmed(result.stopped)) undone = `${undone}; ${STAGED_RESIDUE_ADVICE}`;
                  if (treeDeathUnconfirmed(result.stopped)) {
                    const writes = landingWrites(note, formatPaths);
                    raisedToken = enterMergeQuarantine(repoPath, "(batch fast-forward)", unconfirmedKillReason(`the landing cleanup could not be confirmed dead after a kill; ${writes}`), deps.raisingOpId);
                    undone = `${undone}; ${writes}`;
                    quarantinedByCleanup = true;
                  }
                }
              } catch (cleanupError) {
                residuePossible = true;
                undone = `the cleanup could not finish, and any file it had already moved is in loom-undone in the repository's git folder: ${(cleanupError as Error).message}`;
              }
            }
          }
          return { ok: false, mayHaveLanded, ...(quarantinedByCleanup ? { quarantined: true } : {}), ...(residuePossible ? { residuePossible: true } : {}), reason: `fast-forward failed: ${shownWithoutGitAdvice((e as Error).message, true)}${undone ? ` (${undone})` : ""}` };
        }
        return await verifyLanded();
      } finally {
        resumeVaultAutoCommit(repoPath, pauseToken);
      }
    // @decision 62c4953a (round 2 scope) — opts in: the ff-only writes the canonical index.
    }, { checkIndexLock: true });
    return mainline === undefined ? result : { ...result, mainline };
  } catch (e) {
    if (e instanceof RepoQuarantinedError) return { ok: false, quarantined: true, reason: e.message };
    // @decision 62c4953a — same posture as the quarantine branch above: nothing ran, never a fallback case.
    if (e instanceof CanonicalIndexLockPresentError) return { ok: false, indexLockPresent: true, reason: e.message };
    throw e;
  }
}

/** What the caller's gate callback reports back for the ONE batch gate run — the batching orchestrator
 *  itself is gate-mechanism-agnostic (it never spawns a process or touches GateSemaphore directly), so any
 *  real integration wires `runGate` to whatever this daemon already uses for a real gate run. */
export interface BatchGateResult {
  passed: boolean;
  /** @decision 13571c71 — the batch was withdrawn while queued; no gate ran, so this is never a verdict (`passed:false` alone would read as a red). */
  cancelled?: boolean;
  /** @decision d422e279 — this field's earlier doc asserted a RETRACTED measured claim about how often a
   *  batch's union is reducible. The field itself is RECORD-ONLY: nothing reads it back — `gate_history`
   *  is populated independently, from the same local variables the caller's `runGate` closure computes. */
  emitCompareReduced?: boolean;
  /** Card d422e279: present ONLY when `emitCompareReduced` is `true` — the SAME surfacing obligation
   *  `EmitCompareGateResult`'s own doc (git/worktrees.ts) mandates for a solo reduced merge
   *  (notHermeticExcluded/inertPathsSkipped/changedAssetPaths/isolation caveat), worded for a batch: this
   *  green is a claim about EVERY branch the batch landed, not just one, so the isolation caveat (card
   *  cf4aa7d1 — files run via `test:daemon --only=`, never exercising the rest of the suite around them)
   *  covers the whole landed set at once, not a single branch. The caller threads this onto
   *  `MergeBatchResult.reducedGateWarning`, mirroring how `retryWarning` is already threaded from this
   *  same interface. */
  reducedGateWarning?: string;
  reason?: string;
  detail?: Record<string, unknown>;
  /** Card 67030bb9: whether this batch's gate retried a small set of files in isolation before reaching
   *  `passed` (a comma-joined name list for N>1, a bare name for N=1 — see gate-runner.ts's
   *  `identifyRetriableTestFiles`), and whether that retry itself passed. `undefined` on the overwhelming
   *  majority of batches (no such retry ever fired) — this orchestrator never reads either field itself
   *  (still gate-mechanism-agnostic, per this interface's own header doc); they exist purely so the
   *  caller's OWN post-`runBatchedMerge` handling (sessions/service.ts's `mergeBatch`) can render a
   *  weaker-pass note naming the batch's branch count, which matters more here than on a solo merge: a
   *  green batch retry lands EVERY branch in the batch on the strength of one isolated re-run. */
  retriedFile?: string;
  retryPassed?: boolean;
  /** Card 67030bb9: attempt 1's own output tail — lets the caller's weaker-pass wording distinguish a
   *  timeout-kill retry from a genuine-assertion retry (see `formatWeakerPassWarning`'s own
   *  `isTimeoutKillEntry` check), the same distinction the solo path already makes. CORRECTED (Code
   *  Review round 2, minor #2): an earlier version of this doc claimed `undefined` whenever `retriedFile`
   *  is — false; the real producer (sessions/service.ts's own `runGate` closure) sets this UNCONDITIONALLY
   *  from the SAME gate run's own result, outside the `retriedFile`-gated spread, so it is present on
   *  every genuinely-ran gate regardless of whether a retry fired. Only ever consumed (via
   *  `isTimeoutKillEntry`) when `retriedFile` is ALSO truthy — a caller reading this alongside a null
   *  `retriedFile` simply has nothing to do with it, not evidence of a missing value. */
  outputTail?: string;
}

export interface RunBatchedMergeResult {
  ok: boolean;
  landed: BatchLandedBranch[];
  dropped: BatchDroppedBranch[];
  baseMainSha: string;
  batchHeadSha?: string;
  gatePassed?: boolean;
  gateFailed?: boolean;
  /** @decision 13571c71 — mirrors `BatchGateResult.cancelled`; never also `gateFailed`. */
  cancelled?: boolean;
  forfeited?: boolean;
  /** Card b801bad0 — mirrors {@link FastForwardResult.branchDiverted}: the fast-forward refused because the
   *  canonical checkout was not on the expected mainline branch, either before or after the `--ff-only`. */
  branchDiverted?: boolean;
  /** Card b801bad0 (fix round) — mirrors {@link FastForwardResult.unverified}: the POST-ff re-read itself
   *  failed, so the landing's actual outcome is unknown — distinct from a confirmed `branchDiverted`. */
  unverified?: boolean;
  /** Card b801bad0 (fix round) — mirrors {@link FastForwardResult.observedBranch}: the branch canonical was
   *  actually found checked out on when `branchDiverted` fired. Absent on `unverified` (that outcome is
   *  specifically the case where this could not be read). */
  observedBranch?: string | null;
  /** Mirrors {@link FastForwardResult.mainline}. */
  mainline?: string;
  /** TYPED (card 0d372516 round 2) — `"rollback-unverified"` iff this is the `rollbackUnverified` early
   *  return just below (card 0d372516's own rollback-verification check). Assembly stopped because a
   *  candidate's own failed rollback left the batch worktree unverified. NEVER inferred from `reason`
   *  text — the caller (`mergeBatchTracked`, sessions/service.ts) reads this directly to settle its own
   *  gate-op tombstone honestly (a no-gate-ran `"skipped"` verdict) regardless of whether `landed.length`
   *  is zero or positive; see that call site's own `batchAssemblyAborted` comment for why `landed.length`
   *  alone can't tell this apart from `batchAllDropped`. */
  assemblyAborted?: "rollback-unverified";
  reason?: string;
  gateDetail?: BatchGateResult;
  /** Set iff `forfeited` is true — the canonical HEAD `fastForwardCanonicalMain` observed instead of
   *  `baseMainSha` (card 456f63a4: this was computed by `fastForwardCanonicalMain` but previously
   *  dropped here instead of reaching the caller). */
  currentMainSha?: string;
  /** Card 6cc803b2 — phase instrumentation: wall time of the {@link assembleBatchBranches} call above
   *  (cherry-picking every candidate's own commit range onto the batch tip), ALWAYS present once that
   *  call returns — set regardless of outcome (including the `landed.length === 0` early return), since
   *  assembly genuinely ran either way. This is the ONE phase this instrumentation card measures that
   *  predates gate admission entirely — `mergeBatch`'s own `build_gate` event (sessions/service.ts) only
   *  ever fires once a gate is actually invoked, which never happens on a nothing-landed batch. */
  assemblyMs?: number;
  /** Card 6cc803b2 — phase instrumentation: wall time of the {@link fastForwardCanonicalMain} call below,
   *  present iff that call was actually attempted (a green gate on a non-empty landed set) — `undefined`
   *  on every earlier return (nothing landed, or a rejected/errored gate), where fast-forward is never
   *  reached at all. Covers the forfeit-check read+compare AND, when not forfeited, the `--ff-only`
   *  merge itself — both happen inside the ONE `fastForwardCanonicalMain` call this times, so there is no
   *  finer split between "checking" and "advancing" to report. */
  fastForwardMs?: number;
  /** TYPED (round 4, Code Review b2ebf41f) — true iff this result is a QUARANTINE abort: the canonical
   *  repo was already quarantined at entry, a candidate's own landing quarantined it mid-assembly, or
   *  `fastForwardCanonicalMain` found it quarantined. The caller (`mergeBatchTracked`, sessions/service.ts)
   *  MUST treat this as distinct from every other failure: no per-candidate fallback confirm, and no
   *  batch-worktree removal — leave it for a human. Never inferred from `reason` text. */
  quarantined?: boolean;
  /** @decision 62c4953a — same posture as `quarantined`: {@link fastForwardCanonicalMain} found a real
   *  `.git/index.lock` already present. Same no-fallback/no-cache treatment. */
  indexLockPresent?: boolean;
  /** Card b4080777 — true from the point `onBeforeFastForward` is invoked onward (forfeited,
   *  branchDiverted, unverified, the ff-level `quarantined`/generic-failure shapes, and `ok:true`), false/
   *  absent on every EARLIER return (pre-/mid-assembly quarantine, `rollbackUnverified`, `landed.length
   *  === 0`, a cancelled/rejected gate, `batchHeadMoved`, and the post-gate batch-worktree-HEAD-read
   *  failure). An explicit, typed field BY DESIGN, never inferred from another field's incidental
   *  presence (e.g. `batchHeadSha`) — see docs/decisions/1ac74580-merge-landing-started.md's "Known
   *  residual" section for why the caller (`mergeBatchTracked`, sessions/service.ts) needs this at all. */
  landingStarted?: boolean;
  /** Card b4080777 (Round 2) — mirrors {@link FastForwardResult.mayHaveLanded}: true iff this refusal
   *  cannot rule out that canonical main actually advanced. The caller must exclude a `mayHaveLanded:true`
   *  outcome from the terminal "aborted" write (see docs/decisions/b4080777-batch-ff-refused-terminal-event.md). */
  mayHaveLanded?: boolean;
  /** Mirrors {@link FastForwardResult.residuePossible}. */
  residuePossible?: boolean;
  /** @decision 356538ef (card 7ebb4acf, item 13) — the canonical repo is shallow (found at this function's
   *  own early check). Same no-fallback treatment as `quarantined`/`indexLockPresent` — the caller
   *  (`mergeBatchTracked`) must map it before the generic `!ok` fallthrough, never a per-candidate retry. */
  canonicalRepoShallow?: boolean;
  /** True iff the batch worktree's HEAD (or uncommitted state) no longer matches the tip {@link
   *  assembleBatchBranches} itself assembled (checked pre-gate and post-gate). Same no-fallback/no-cache
   *  treatment as `quarantined`/`branchDiverted` — map it BEFORE the generic `!ok` fallthrough.
   *  @decision 043d83d2 — never retry a per-candidate fallback on this outcome; it is a fact about the
   *  worker-writable worktree ref, not the resolved candidates. */
  batchHeadMoved?: boolean;
  /** With `batchHeadMoved`: HEAD was read and is the assembled tip; only files differ. */
  headVerified?: boolean;
  /** Bounded, content-free dirty-entry listing (status + path) when a `batchHeadMoved` refusal was driven by the worktree's uncommitted state. */
  dirtyEntries?: GateDirtyEntries;
  /** @decision cb762c4b — mirrors {@link FastForwardResult.operationOpen}. */
  operationOpen?: boolean;
  /** @decision 57f9cdd9 — mirrors {@link FastForwardResult.canonicalTrustRefusal}. */
  canonicalTrustRefusal?: boolean;
  /** @decision cb762c4b — set with `canonicalTrustRefusal` when assembly raised it, so no gate ran:
   *  `picked` = the branches picked into the batch worktree until then. */
  assemblyTrustRefusal?: { picked: number };
}

/**
 * The top-level batch orchestrator. `batchWorktreePath` must already exist, cut from canonical main's
 * CURRENT tip (`baseMainSha`) — creating/destroying that worktree is the caller's job (reuse the same
 * `createWorktree`/cleanup every worker worktree already uses; this module has no opinion on provisioning).
 *
 * Assembles `candidates` into the batch worktree, gates the result ONCE via the injected `runGate`
 * callback, and on green fast-forwards canonical main. On a RED gate or a forfeit, this does NOT retry or
 * bisect — it reports the outcome and leaves canonical main untouched; the caller is expected to fall back
 * to gating every ORIGINAL candidate individually (today's path).
 *
 * `runGate`'s third argument is the ACTUAL landed-branch count for this gate run — `landed.length` AFTER
 * any conflict/assembly drop-outs, never the requested K — so a caller stamping this onto the gate child's
 * env (card dbc6f660's `LOOM_GATE_BATCH_SIZE`) reports what the gate genuinely covered. Its FOURTH argument
 * (card 6cc803b2) is the wall time {@link assembleBatchBranches} just took, handed through so the caller's
 * own gate-settle audit event (which fires before this function knows anything about fast-forward — see
 * `RunBatchedMergeResult.fastForwardMs`'s own doc) can report the assembly phase on the SAME event.
 *
 * `runGate`'s FIFTH argument is the assembled tip ({@link BatchAssembleResult.assembledTipSha}).
 * @decision 043d83d2 — a caller resolving gate-reduction eligibility MUST classify against this sha,
 * never the bare string `"HEAD"` — mirrors decision `56c10535` on the solo path.
 */
export async function runBatchedMerge(
  repoPath: string, batchWorktreePath: string, baseMainSha: string, candidates: BatchCandidate[],
  runGate: (worktreePath: string, baseMainSha: string, landedCount: number, assemblyMs: number, assembledTipSha: string) => Promise<BatchGateResult>,
  deps: BatchGitDeps = {},
  // @decision 1ac74580 — call ONCE, right after `gate.passed`, strictly before `fastForwardCanonicalMain`
  // — never earlier (a dropped/gate-failed candidate must never see it) or later (it must precede the
  // write it's named for).
  onBeforeFastForward?: (landed: BatchLandedBranch[]) => void,
): Promise<RunBatchedMergeResult> {
  // @decision 356538ef (card 7ebb4acf, item 13) — checked FIRST, even before the quarantine check, and
  // flagged canonicalRepoShallow so mergeBatchTracked maps it before the generic `!ok` fallthrough — this
  // IS the in-flight backstop for a repo that turns shallow after mergeBatchTracked's own top check.
  const shallowReason = await detectShallowCanonicalRepo(repoPath, deps.timeoutMs ?? GIT_OP_TIMEOUT_MS, deps.gitFactory);
  if (shallowReason) return { ok: false, landed: [], dropped: [], baseMainSha, reason: shallowReason, canonicalRepoShallow: true };
  // QUARANTINE CHECK (round 4, convergence point) — before assembly even starts, so a repo already
  // quarantined by an unrelated op never burns worktree/assembly work, let alone a shared gate slot.
  const quarantineCheck = assertRepoNotQuarantined(repoPath);
  if (!quarantineCheck.ok) {
    return { ok: false, landed: [], dropped: [], baseMainSha, quarantined: true, reason: quarantineCheck.reason };
  }
  const assembleStartMs = Date.now();
  const { landed, dropped, quarantined, canonicalTrustRefusal, canonicalTrustReason, rollbackUnverified, headMoved, headMovedReason, assembledTipSha } = await assembleBatchBranches(repoPath, batchWorktreePath, candidates, deps, baseMainSha);
  const assemblyMs = Date.now() - assembleStartMs;
  // A candidate quarantining the repo mid-assembly ABORTS THE WHOLE BATCH (round 4, ruling 1c): no gate,
  // no fast-forward, no per-candidate fallback — the caller must also skip worktree removal on this flag.
  if (quarantined) {
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, quarantined: true, reason: "a candidate's own unconfirmed tree-kill quarantined the canonical repo mid-assembly — aborting the whole batch" };
  }
  // @decision cb762c4b — before the gate and with no per-candidate fallback, as at admission and fast-forward.
  if (canonicalTrustRefusal) {
    const waiting = landed.filter((l) => l.noop).map((l) => l.branch);
    const reason = `${canonicalTrustReason ?? "a canonical-git trust refusal during assembly"}${waiting.length ? ` (${waiting.join(", ")}: already on main, finalized by the next merge_batch or a solo worker_merge_confirm)` : ""}`;
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, canonicalTrustRefusal: true, assemblyTrustRefusal: { picked: landed.length - waiting.length }, reason };
  }
  // @decision 0d372516 — checked BEFORE `landed.length === 0` (fires even when something already landed);
  // deliberately NOT `quarantined:true` — the caller's ordinary per-candidate solo fallback still applies.
  if (rollbackUnverified) {
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, assemblyAborted: "rollback-unverified", reason: "batch assembly aborted: a candidate's rollback could not be verified clean" };
  }
  // @decision 043d83d2 (S1) — checked BEFORE `landed.length === 0` (fires even when an earlier candidate
  // already landed): a worker-writable-ref tamper DURING assembly, never a fact about any candidate —
  // same no-fallback treatment as the pre-/post-gate `batchHeadMoved` checks further down.
  if (headMoved) {
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, batchHeadMoved: true, reason: headMovedReason ?? "the batch worktree's HEAD moved unexpectedly during assembly" };
  }
  if (landed.length === 0) {
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, reason: "nothing landed cleanly into the batch — every candidate was dropped" };
  }
  // @decision 043d83d2 (S2 follow-up) — now close to unreachable: assembledTipSha seeds from the trusted
  // baseMainSha when non-empty; only an EMPTY baseMainSha AND a failed initial HEAD read (both
  // pre-existing failure modes) can still leave it undefined. Fail-closed backstop, flagged batchHeadMoved.
  if (!assembledTipSha) {
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, batchHeadMoved: true, reason: "assembly landed candidates but could not pin the resulting batch tip from its own results — refusing rather than trust a later, independently re-readable ref" };
  }
  // @decision 043d83d2 — cross-check the pin IMMEDIATELY, before the gate even runs: catches a tamper in
  // the narrow window since assembly's own last commit, untampered for the gate's own reduction check
  // below. (S2) ALSO refuses on a dirty tree here, mirroring the solo path's `captureGatedTip` pre-gate check.
  // @decision 3a5c5d4a (round 5, fifth review correction) — trustedMainRoot must be
  // defaultTrustedMainRoot(repoPath), never repoPath bare, or B-1 returns for a subdir-bound batch.
  const preGateStamp = await computeWorktreeGateStamp(batchWorktreePath, { timeoutMs: deps.timeoutMs, gitFactory: deps.gitFactory, trustedMainRoot: defaultTrustedMainRoot(repoPath) });
  if (preGateStamp.head !== assembledTipSha || preGateStamp.dirty) {
    const preDirtyList = preGateStamp.dirty ? formatGateDirtyEntries(preGateStamp.dirtyEntries) : "";
    if (preDirtyList) console.warn(`[batch-merge] pre-gate refusal — dirty batch worktree entries: ${preDirtyList}`);
    const preHead = preGateStamp.head ?? preGateStamp.headRead ?? null; // for what is SAID; the refusal stands either way
    return {
      ok: false, landed, dropped, baseMainSha, assemblyMs, batchHeadMoved: true,
      ...(preGateStamp.dirty && preGateStamp.dirtyEntries ? { dirtyEntries: preGateStamp.dirtyEntries } : {}),
      ...(preHead === assembledTipSha ? { headVerified: true } : {}),
      // Say what was found. HEAD still on the assembled tip with files that differ is what a filter of the
      // repository's does with nobody tampering; a moved HEAD keeps its own warning, dirty or not.
      reason: preHead === assembledTipSha
        ? `the batch worktree carries uncommitted changes before the gate even runs (tip ${assembledTipSha.slice(0, 7)})${preDirtyList ? ` [dirty: ${preDirtyList}]` : ""} — refusing: a file's content on disk differs from what was committed. A clean or smudge filter of the repository's can do that, and so can anything else that writes in that worktree`
        : `the batch worktree's HEAD (${preHead ?? "unreadable"}) no longer matches the tip assembly just built (${assembledTipSha.slice(0, 7)}) — refusing before the gate even runs; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
    };
  }
  const gate = await runGate(batchWorktreePath, baseMainSha, landed.length, assemblyMs, assembledTipSha);
  if (!gate.passed) {
    // An admission-time forfeit (see service.ts's `BatchAdmissionForfeitError`) maps to the SAME
    // `forfeited` shape the end-of-gate fastForwardCanonicalMain refusal below produces, so every
    // downstream consumer is reused as-is — never `gateFailed`/`isMergeGateRed`, below: the gate command
    // genuinely never ran, so this is not a test/build failure.
    // @decision 627b38c7 — never fall through to the generic gateFailed computation for this case.
    if (gate.detail?.forfeitedAtAdmission === true) {
      return {
        ok: false, landed, dropped, baseMainSha, assemblyMs, gatePassed: false, gateDetail: gate, forfeited: true,
        currentMainSha: gate.detail.currentMainSha as string | undefined,
        reason: gate.reason ?? "canonical main advanced before this batch's gate was admitted",
      };
    }
    // Card 89c4c950: an admission-time canonical-git TRUST REFUSAL (see service.ts's
    // `BatchAdmissionTrustRefusalError`) maps to the SAME no-fallback `canonicalTrustRefusal` shape the
    // end-of-gate `fastForwardCanonicalMain` refusal below produces — every downstream consumer (the
    // no-fallback `runFallback` posture, the never-cached `classifyOutcome` string, the
    // `[loom:merge-batch-trust-refusal]` nudge) is reused as-is, never the forfeit's own per-branch
    // re-gate fallback above: a trust refusal is about the canonical checkout's TRUSTWORTHINESS, not about
    // whether main moved, so re-attempting each candidate solo would just re-hit the identical refusal.
    if (gate.detail?.canonicalTrustRefusalAtAdmission === true) {
      return {
        ok: false, landed, dropped, baseMainSha, assemblyMs, gatePassed: false, gateDetail: gate, canonicalTrustRefusal: true,
        reason: gate.reason ?? "a canonical-git trust refusal at gate admission",
      };
    }
    // Card 92be634e: a reduced-gate --only-file= overflow write failure never ran any gate step at all —
    // it must never count as a merge-gate RED (recordMergeGateFailure/gateOwed), matching the solo path,
    // which never touches merge-gate state for this same failure. `isMergeGateRed` itself stays untouched
    // (card 13571c71's "one rule" for every OTHER caller); this is a one-site override, same shape as the
    // `cancelled` spread immediately after it.
    const reducedGateOnlyFileFailed = gate.detail?.reducedGateOnlyFileFailed === true;
    return { ok: false, landed, dropped, baseMainSha, assemblyMs, gatePassed: false, gateFailed: reducedGateOnlyFileFailed ? false : isMergeGateRed(gate), ...(gate.cancelled ? { cancelled: true } : {}), gateDetail: gate, reason: gate.reason ?? "batch gate failed" };
  }
  // @decision 043d83d2 — re-stamp AFTER the gate (which can run for minutes) and compare against the SAME
  // pin, never a fresh independent read: a HEAD swap during the gate, or an uncommitted edit to a tracked
  // file with HEAD left untouched (the card 975c774b dirty-worktree shape), both fail this the same way.
  // @decision 3a5c5d4a (round 5, merge note a) — a restored post-gate HEAD re-read here (trustedMainRoot
  // and all) IS the original worker-writable-HEAD hole 043d83d2 closes; the pinned tip is never
  // second-guessed by a live read again, no matter how trustworthy the read itself is made.
  const postGateStamp = await computeWorktreeGateStamp(batchWorktreePath, { timeoutMs: deps.timeoutMs, gitFactory: deps.gitFactory, trustedMainRoot: defaultTrustedMainRoot(repoPath) });
  const pinnedPreStamp: WorktreeGateStamp = { head: assembledTipSha, dirty: preGateStamp.dirty, dirtyHash: preGateStamp.dirtyHash };
  if (gateStampsDiffer(pinnedPreStamp, postGateStamp)) {
    const postDirtyList = postGateStamp.dirty ? formatGateDirtyEntries(postGateStamp.dirtyEntries) : "";
    if (postDirtyList) console.warn(`[batch-merge] post-gate refusal — dirty batch worktree entries: ${postDirtyList}`);
    return {
      ok: false, landed, dropped, baseMainSha, assemblyMs, gatePassed: true, gateDetail: gate, batchHeadMoved: true,
      ...(postGateStamp.dirty && postGateStamp.dirtyEntries ? { dirtyEntries: postGateStamp.dirtyEntries } : {}),
      ...((postGateStamp.head ?? postGateStamp.headRead) === assembledTipSha ? { headVerified: true } : {}),
      reason: `the batch worktree changed during the gate — HEAD now reads ${postGateStamp.head ?? postGateStamp.headRead ?? "unreadable"}, expected the gated tip ${assembledTipSha.slice(0, 7)} (or its uncommitted state changed)${postDirtyList ? ` [dirty: ${postDirtyList}]` : ""} — refusing to fast-forward; this worktree's HEAD lives in the shared, worker-writable .git and may have been tampered with`,
    };
  }
  // @decision 1ac74580 — fire right here, immediately before the fast-forward: the one irreversible write
  // for the whole batch. `landed` (never `dropped`) is exactly who could end up with their own landing.
  onBeforeFastForward?.(landed);
  const ffStartMs = Date.now();
  const ff = await fastForwardCanonicalMain(repoPath, baseMainSha, assembledTipSha, deps);
  const fastForwardMs = Date.now() - ffStartMs;
  if (!ff.ok) {
    return {
      ok: false, landed, dropped, baseMainSha, batchHeadSha: assembledTipSha, assemblyMs, fastForwardMs, gatePassed: true, gateDetail: gate,
      forfeited: !!ff.forfeited, reason: ff.reason, currentMainSha: ff.currentMainSha, landingStarted: true,
      ...(ff.quarantined ? { quarantined: true } : {}), ...(ff.indexLockPresent ? { indexLockPresent: true } : {}), ...(ff.operationOpen ? { operationOpen: true } : {}),
      ...(ff.canonicalTrustRefusal ? { canonicalTrustRefusal: true } : {}),
      ...(ff.branchDiverted ? { branchDiverted: true } : {}),
      ...(ff.unverified ? { unverified: true } : {}), ...(ff.observedBranch !== undefined ? { observedBranch: ff.observedBranch } : {}),
      ...(ff.mayHaveLanded ? { mayHaveLanded: true } : {}), ...(ff.residuePossible ? { residuePossible: true } : {}),
      ...(ff.mainline !== undefined ? { mainline: ff.mainline } : {}),
    };
  }
  return { ok: true, landed, dropped, baseMainSha, batchHeadSha: assembledTipSha, assemblyMs, fastForwardMs, gatePassed: true, gateDetail: gate, landingStarted: true };
}
