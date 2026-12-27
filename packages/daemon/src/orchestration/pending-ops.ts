import { randomUUID } from "node:crypto";
import { quarantineHeldByOp } from "../git/merge-quarantine.js";

export type PendingOpKind = "spawn" | "merge" | "gate";
export type PendingOpState = "running" | "done" | "failed";

/**
 * Caller-defined terminal classification, distinguishing WHY an op ended rather than just THAT it ended —
 * e.g. `confirmWorkerMergeTracked` classifies a settled "merge" op as `"merged"` | `"rejected"` |
 * `"failed"` (see its `classifyOutcome` — a resolved `{merged:false}` gate rejection and a resolved
 * `{merged:true}` success both settle to op-state `"done"`, so `state` alone can't tell them apart). The
 * registry itself is vocabulary-agnostic — plain caller-chosen strings, not a fixed union — so other kinds
 * (spawn/gate) can adopt it later with their own vocabulary, or never pass `classifyOutcome` at all (then
 * `outcome` is simply never set, byte-identical to before this existed).
 */
export type PendingOpOutcome = string;

/** @decision 171297dc — a CANCELLED settle is not a verdict (no gate ever ran): never cache it in either
 *  cache or replay it — a manager's documented "just re-call" retry would be handed the same stale
 *  cancellation forever.
 *  @decision 99a1cf6f — a stale-base rejection is a real, resolved verdict about canonical MAIN, not the
 *  branch: never serve it from either cache to a later re-confirm — a branch-keyed identity string can't
 *  capture that main has moved on.
 *  Card 6325bc74 — an ownership refusal ("not your worker") is a fact about the CALLING MANAGER, a
 *  dimension this cache doesn't key on at all: never cache or replay it, or a refusal correct for one
 *  manager gets served forever to a different (or since-corrected) one.
 *  @decision 975c774b — a verdict produced while the worktree changed under the gate ("worktree-dirty")
 *  describes files matching no commit, so a ref-keyed identity can't vouch for it: never cache or replay it.
 *  @decision 13571c71 — "post-gate-error": a batch step AFTER a passing gate threw, so the outcome is UNKNOWN (main may or may not have moved): never replay it, a re-call must re-mint and re-derive from real git.
 *  @decision fb525c31 — "squash-refused": a refusal about the CANONICAL CHECKOUT's state (or a post-gate squash failure), not the branch; cleaning the checkout moves no identity, so a cached replay would be stale. Never cache or replay it.
 *  @decision 975c774b — likewise "gate-tip-moved": a PASS refused because the branch moved after the gate spawned, or (card 94c28d2a, `gateRoundTripFail`) a FAIL earned on a run whose tip left the gated commit and came back.
 *  @decision b801bad0 — "branch-diverted"/"ff-unverified": a batch fast-forward refusal describing the
 *  CANONICAL CHECKOUT at fast-forward time, not the resolved candidate branches — like "squash-refused", a
 *  branch-keyed cache key can't see a restored checkout, so a cached replay would be stale. Never cache either.
 *  @decision 0eaaa693 — "fork-point-diverged": this worker's recorded cut base is not an ancestor of the
 *  canonical target — a real verdict about the CANONICAL CHECKOUT's current lineage, not a fact about the
 *  branch's own content; a branch-keyed cache key can't see the checkout move back. Never cache or replay.
 *  @decision 0eaaa693 (round 3) — "fork-point-unverified": the PROBE itself failed (transient git error),
 *  not a confirmed fact — identity can stay IDENTICAL across a re-call (nothing really moved), so a
 *  branch/main-tip-keyed cache can't tell "still broken" from "blip now cleared". Never cache or replay.
 *  @decision 7e5b23e7 — "quarantined": a refusal about the CANONICAL REPO being quarantined, not the
 *  branch — a branch-keyed cache key can't see a human's later quarantine-clear, so a cached replay
 *  would serve the stale refusal forever. Never cache or replay it.
 *  @decision 8c3d6c04 — "union-merge-transient": a union-merge failure caused by a momentary git-child
 *  condition (confirmed-kill timeout, or an EAGAIN/EMFILE/ENFILE/EBUSY spawn error), not branch/main
 *  content — a branch-keyed cache key can't see the host condition clear. Never cache or replay it.
 *  @decision 9f5ae011 — "solo-merge-transient": the squash/commit step's own cleanup (`resetOrSkip`) was
 *  itself confirmed-kill-timed-out, even after its one retry — same reasoning as "union-merge-transient",
 *  one layer later. A branch-keyed cache key can't see the host condition clear. Never cache or replay it.
 *  @decision 24c22912 — "landed-content-diverged": the preLanded producer's squash staged non-empty
 *  content it expected to be a no-op (main no longer carries it, most often a revert). Real verdict about
 *  main, like "stale-base", never about the branch: never cache or replay it.
 *
 *  Card bd9a483b — "ungated-landing-check-failed": the safety-net check failed on an interval-skipped
 *  landing. A re-call after the human fixes it (or the command) must genuinely re-run, never replay.
 *  @decision 92be634e — "reduced-gate-only-file-failed": a transient prep-time failure, never about the
 *  branch's content — never cache or replay it; see the docs/decisions record for the full reasoning.
 *  @decision 62c4953a — "canonical-index-lock-present": same reasoning as "quarantined" — a refusal about
 *  the canonical repo's `.git/index.lock`, not the branch; a human removing it must see a fresh
 *  re-confirm, never a stale cached refusal from before it was removed.
 *  @decision 043d83d2 — "batch-head-moved": the batch worktree's HEAD (or uncommitted state) no longer
 *  matched the tip assembly itself pinned — a fact about the worker-writable worktree ref at that instant,
 *  not about the resolved candidates; a re-fire must genuinely re-assemble, never replay a stale refusal.
 *  @decision b4cc7114 (round 2, M1) — "stranded-verification-refused": the stranded-work CHECK itself was
 *  refused (a commondir-trust mismatch), not a branch verdict; repairing the shared `.git` never moves the
 *  branch's HEAD, so a cached replay would serve the same stale refusal forever. Never cache or replay.
 *  @decision f2b4d684 (round 4/5) — "landed-tip-unverifiable": a solo retain, or a held-branch owed-range
 *  refusal, caused by an UNVERIFIABLE trailer/git read (transient), never a late/moved commit. Never
 *  cache or replay.
 *  @decision 7f86c02f — "unknown": a THROWN confirm whose own race-recovery re-derive could not prove
 *  either way whether the squash had landed — the recovery PROBE itself was inconclusive, same shape as
 *  "landed-tip-unverifiable"/"fork-point-unverified" above. Never cache or replay.
 *  @decision 08c36dae — "canonical-trust-refusal"/"head-moved-unverified"/"squash-landed-unread": each
 *  describes the CANONICAL CHECKOUT's transient state at one attempt, never a stable branch fact — never
 *  cache or replay any of the three, or a cleared condition replays stale forever.
 *  @decision c395b4fb — "pre-squash-residue-unclearable": same reasoning — a human clearing the
 *  pre-existing residue by hand must see a fresh re-confirm, never a stale cached refusal.
 *  @decision cb762c4b — "landing-mismatch": a fact about the canonical checkout at one attempt, same rule. */
const NEVER_CACHED_OUTCOMES: ReadonlySet<PendingOpOutcome> = new Set(["cancelled", "canonical-operation-open", "batch-residue","landing-mismatch", "policy-refused", "stale-base", "not-your-worker", "worktree-dirty", "gate-tip-moved", "gate-owed", "reviewed-tip-moved", "squash-refused", "post-gate-error", "branch-diverted", "fork-point-diverged", "fork-point-unverified", "ff-unverified", "quarantined", "union-merge-transient", "solo-merge-transient", "landed-content-diverged", "ungated-landing-check-failed", "reduced-gate-only-file-failed", "canonical-index-lock-present", "worktree-gone-landing-unconfirmed", "worktree-missing-at-admission", "worktree-reuse-refused", "branch-tip-unresolvable", "canonical-repo-shallow", "batch-head-moved", "stranded-verification-refused", "landed-tip-unverifiable", "unknown", "canonical-trust-refusal", "head-moved-unverified", "squash-landed-unread", "pre-squash-residue-unclearable", "host-leg-transient", "landing-unread"]);

/**
 * The externally-visible projection of a pending op — safe to serialize over MCP. Never carries the
 * settled `result`/`error` (those are delivered exactly once, via {@link PendingOpRegistry.attach}'s
 * consume-on-read) — surfacing (`peek()`/`listByManager()`, worker_list's `pendingMerge` field / the
 * pending-spawn placeholder row) sees a RUNNING op's view, OR — only for a `key` whose `attach()` call
 * opted into `retainMs` — a brief RETAINED terminal view after it settles (see the class doc's "RETAINED
 * TERMINAL VIEW" section). A key with no retention opts in still evicts on settle exactly as before, so
 * surfacing for spawn/gate ops is completely unchanged.
 */
export interface PendingOpView {
  opId: string;
  kind: PendingOpKind;
  key: string;
  managerSessionId: string;
  startedAt: string;
  state: PendingOpState;
  /** Set only when the settling `attach()` call passed `classifyOutcome`; absent otherwise (e.g. every
   *  RUNNING view, and every settled spawn/gate op today). */
  outcome?: PendingOpOutcome;
}

interface Entry<T> {
  opId: string;
  kind: PendingOpKind;
  key: string;
  managerSessionId: string;
  startedAt: string;
  state: PendingOpState;
  result?: T;
  /** The RAW thrown value (never stringified) — preserves error subclass identity (e.g. UsageLimitError
   *  + its `retryAfter`) through the settle/consume path, so a caller's `instanceof` check still works
   *  exactly as it would on a direct synchronous throw. */
  error?: unknown;
  /** Set from `attach()`'s `classifyOutcome` opt at settle time, BEFORE eviction — so the `projectView()`
   *  this registry hands to a RETAINED-view write already carries it. Undefined when no `classifyOutcome`
   *  was given (every call site except confirmWorkerMergeTracked, today). */
  outcome?: PendingOpOutcome;
  /** Resolves once `state` leaves "running" — the seam every `attach()` call (fresh or retry) races
   *  against its own `waitMs`, so multiple concurrent callers can all observe the SAME single
   *  underlying `run()` outcome without triggering a second invocation. Each awaiter holds `e` by
   *  REFERENCE, so reading `e.state`/`e.result`/`e.error` after this resolves is safe even once the map
   *  entry itself has been evicted (see `attach()`'s settle callback). */
  settle: Promise<void>;
  /** True once some `attach()` call has actually been told this op is still pending (a `waitMs` race that
   *  timed out before `run()` settled). Gates the completion callback below: a caller who observed the FAST
   *  path already has the outcome inline (nothing to push); a caller who was told "pending" may go do
   *  something else entirely instead of re-polling, so the terminal settle is the only guaranteed delivery
   *  moment for them — see `attach()`'s `onSettledAfterPending`. */
  surfacedPending: boolean;
  /** Set ONLY for a genuinely fresh entry (never for one this call merely attached to as already-running,
   *  and never populated at all for a cache hit — see `attach()`'s own doc, card 615967c5, the
   *  cached-verdict-legibility fix). Carried on the entry itself (not just handed back to the minting
   *  call) so a LATER caller that attaches to this SAME still-running op — a poll — sees the identical
   *  reason, not `undefined`. */
  freshMint?: FreshMintInfo;
}

/** WHY a fresh op was just minted instead of the caller's `attach()` call being served from a cache — see
 *  the class doc's "UNTIL-SUPERSEDED VERDICT CACHE" section for the caching this classifies. Only ever
 *  set for a `key` that opted into `opts.retainVerdictUntilSuperseded` (today: merge); every other kind
 *  leaves this `undefined` (byte-identical to before this existed).
 *  - `"forced"`: `opts.bypassRetained` — the caller explicitly asked to skip every cache and run for real.
 *  - `"identity-mismatch"`: a cached verdict existed for this `key` but its `identity` did not match this
 *    call's `opts.verdictIdentity` — e.g. for merge, the branch tip moved. This is an OBSERVATION about
 *    the identity string, never a claim about WHY it moved: it collapses several distinct causes — a
 *    sibling's squash landed, the worker itself pushed a new commit, or (sometimes) a merge op's OWN pre-gate
 *    union-merge — that this registry has no way to tell apart. (Card 8b1fb28f narrowed that last cause: a
 *    gate-FAILED rejection is cached under the tip the final gate ran on — `opts.identityFromValue` — so the
 *    union-merge no longer causes one THERE; it still can for a forwarded op whose gate never ran/passed, or
 *    whose stamp was dropped.)
 *  - `"genuinely-new"`: no cached verdict has ever been recorded for this `key` (in this daemon process —
 *    see the class doc's PROCESS-LOCAL note; a restart also produces this).
 *  `priorIdentity` is the identity recorded on the verdict this mint superseded/bypassed, when one
 *  existed — always present for `"identity-mismatch"`, present for `"forced"` only if a prior verdict
 *  happened to exist, absent for `"genuinely-new"`. This is an OBSERVED FIELD, not an assertion of cause:
 *  it names what the registry recorded, never why the identity changed. */
export interface FreshMintInfo {
  /** `"main-advanced"` (card c06f876a) is NEVER produced by this registry (it only compares opaque strings): a caller that
   *  folds a mainline tip into its identity may re-label an `"identity-mismatch"` whose branch component matches but
   *  whose main component differs.
   *  @decision 3a460d4a — `"identity-unresolved"` (one or both sides `undefined`) is distinct from
   *  `"identity-mismatch"` (two DEFINED, different identities): a caller's note must never claim a tip
   *  "moved" when neither side ever resolved. */
  reason: "identity-mismatch" | "identity-unresolved" | "forced" | "genuinely-new" | "main-advanced" | "parked-folder" | "branch-moved";
  priorIdentity?: string;
  /** Set ONLY by a caller that re-labels to `"main-advanced"` (card c06f876a): the mainline tips the prior verdict was
   *  earned against and this call resolved, for reporting. */
  priorMainTip?: string;
  currentMainTip?: string;
  /** NEVER set by this registry — it only ever knows the identity a PAST settle recorded, not what a
   *  caller can freshly resolve NOW. A caller that also resolves its own "current" identity (e.g.
   *  confirmWorkerMergeTracked's `verdictIdentity`, read fresh before every `attach()` call) may fold it
   *  in here, on the result THIS registry already handed back, purely for reporting symmetry with
   *  `priorIdentity`. Left `undefined` by any caller that doesn't. */
  currentIdentity?: string;
}

/**
 * Card 4aedde84 — the mirror of {@link FreshMintInfo} for the branch that used to be silent: set on a
 * settled `AttachResult` ONLY when it was served from either cache read at the top of `attach()` (the
 * never-expiring `untilSupersededVerdicts` map, or the TTL'd `retained` map) rather than from a genuine
 * `run()` invocation. `identity` is the identity the REPLAYED verdict was validated against, when the
 * registry knows it — always present for an `untilSupersededVerdicts` hit (that map always records one,
 * even `undefined` for an identity-agnostic caller); a plain TTL `retained` hit only carries one when the
 * minting call passed `opts.verdictIdentity` (see `retain()`'s own doc — the field was added to
 * `RetainedView` by this same card). SET IN A DISJOINT BRANCH FROM `freshMint`: both are decided by the
 * SAME cache-read-vs-mint fork at the top of `attach()`, so a result can never carry both — never derive
 * "cache hit" from `!freshMint` at a call site when this field exists to say so directly. NEVER set on a
 * `{settled:false}` (pending) result — both cache-read branches this type comes from return SETTLED
 * results unconditionally (see attach()'s own code); a still-running op is always either a genuinely fresh
 * mint or an attach to one, never a cache replay, so `cacheHit` is structurally absent from the pending
 * variant of {@link AttachResult} below, not merely usually undefined.
 */
export interface CacheHitInfo {
  identity?: string;
  /** Set only on a replay of the op that raised a still-standing canonical-repo quarantine. */
  quarantineRaiser?: true;
}

export type AttachResult<T> =
  | { settled: true; ok: true; value: T; freshMint?: FreshMintInfo; cacheHit?: CacheHitInfo }
  | { settled: true; ok: false; error: unknown; freshMint?: FreshMintInfo; cacheHit?: CacheHitInfo }
  | { settled: false; op: PendingOpView; freshMint?: FreshMintInfo };

/** @decision 94725dcb — never cast/`any` a production `attach()` call to dodge the required `owner`
 *  param; `undefined` at runtime is reachable only from untyped test scaffolding, never a sanctioned
 *  production escape hatch. */
export type OwnerCheck =
  | { exempt: true; reason: string }
  | { isOwner: (existing: PendingOpView | undefined) => boolean; refuse: (existing: PendingOpView | undefined) => unknown };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Card 89539537 — see {@link PendingOpRegistry.awaitSettleByOpId}'s own doc for the full rationale. Sized
 *  generously relative to the brief race window it exists to cover (a caller reading its own opId promptly
 *  after being told "pending"), not a general-purpose cache lifetime. */
const SETTLE_BY_OPID_RETENTION_MS = 60_000;

/** @decision 164f7915 — clear the timer on either race outcome, not just its own firing.
 *  Exported (card cee17efe) for `GateSemaphore.waitForSettleBriefly` to reuse, rather than a second copy. */
export function clearableSleep(ms: number): { promise: Promise<void>; clear: () => void } {
  let timer: ReturnType<typeof setTimeout>;
  const promise = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  return { promise, clear: () => clearTimeout(timer) };
}

/** The common allowlisted-fields shape both `Entry` and `RetainedView` satisfy — used ONLY to type
 *  {@link projectView}'s input, so that function is the single place either internal shape is narrowed
 *  down to the caller-facing {@link PendingOpView}. */
type ViewSource = Pick<PendingOpView, "opId" | "kind" | "key" | "managerSessionId" | "startedAt" | "state" | "outcome">;

/** ALLOWLIST projection (CR nitpick, card 33172f01): builds the caller-facing view by naming exactly the
 *  fields that belong on it, rather than destructuring the internal source and denying specific ones. An
 *  allowlist makes a future internal-only field (like `RetainedView.rawOutcome`) leak-proof by
 *  construction — adding one never requires remembering to also add it to a denylist. */
function projectView(e: ViewSource): PendingOpView {
  return {
    opId: e.opId, kind: e.kind, key: e.key, managerSessionId: e.managerSessionId, startedAt: e.startedAt, state: e.state,
    ...(e.outcome !== undefined ? { outcome: e.outcome } : {}),
  };
}

/** A retained terminal view plus its expiry — see the class doc's "RETAINED TERMINAL VIEW" section. */
interface RetainedView extends PendingOpView {
  expiresAt: number; // epoch ms (Date.now())
  /** The RAW settled outcome (value or error — never stringified), separate from the classified `outcome`
   *  string above. Lets `attach()` short-circuit a re-call landing within the retention window by handing
   *  this back directly instead of starting a genuinely fresh op (card 33172f01) — `peek()` never surfaces
   *  this field (it's stripped in the same projection that already drops `expiresAt`), so it stays purely
   *  an internal dedupe channel, not a caller-facing one. */
  rawOutcome: { ok: true; value: unknown } | { ok: false; error: unknown };
  /** Card 4aedde84 — the identity this view's minting call resolved (`opts.verdictIdentity`), carried so a
   *  later TTL `retained`-cache hit can report it via `CacheHitInfo.identity` exactly as the durable
   *  `untilSupersededVerdicts` map already does. `undefined` for a caller that never opts into identity
   *  tracking, byte-identical to before this field existed. */
  identity?: string;
}

/** A settle verdict remembered UNTIL SUPERSEDED — never on a clock — for `opts.retainVerdictUntilSuperseded`.
 *  PROCESS-LOCAL, NOT PERSISTED (deliberately not named "durable" — that word is reserved elsewhere in this
 *  file for the DB-persisted `pending_gate_ops` tombstone row). Deliberately NOT a `RetainedView`: it
 *  carries none of the display-facing fields (`peek()`/worker_list's `pendingMerge` stays on the existing
 *  TTL'd `retained` map), only what `attach()`'s dedupe check needs to hand back a cached answer.
 *  @decision 1555e361 — "until superseded" alone is not enough for merge: never serve a cache hit whose
 *  freshly-resolved identity mismatches the identity recorded at settle — that mismatch is a genuine miss
 *  and must fall through to a fresh mint, not the stale rejection for a commit that no longer exists. */
interface UntilSupersededVerdict {
  rawOutcome: { ok: true; value: unknown } | { ok: false; error: unknown };
  identity?: string;
}

/**
 * Daemon-global registry of long-running orchestration ops (worker_spawn / worker_merge_confirm) that
 * can be POLLED and RE-ATTACHED — generalizes the old bare `inFlightSpawnTaskIds` claim Set (a
 * throw-on-retry mutex) into a record whose outcome a client can come back for.
 * @decision b9515beb — never reintroduce a bare claim-Set / throw-on-retry mutex here: a caller whose own
 * client-side MCP timeout fires on a minutes-long gate run needs a way to ask "did it land?", not just an
 * "already in flight" throw with no path to find out.
 *
 * One op per `key` at a time (spawn: `spawn:${taskId}`; merge: `merge:${workerSessionId}`; gate:
 * `gate:${workerSessionId}` — card 7f96aa09, a worker's own daemon-mediated DoD self-check; merge-batch:
 * `merge-batch:${managerSessionId's LINEAGE ROOT}:${sorted, comma-joined LINEAGE ROOTS of the resolved
 * candidate set's workerSessionIds}` — card f944d4e4 minted this key from raw ids).
 * @decision 3a2dac9c — never key a pending merge/merge-batch op on a raw session id a `worker_recycle`
 * could later replace: both the read side (`peekPendingMerge`) and the write side's key selection must
 * walk the `recycledFrom` chain (or lineage root), or a recycle mid-flight forks the dedupe in two.
 *
 * The "gate" kind has no separate owning manager: its `managerSessionId` field holds the CALLING WORKER's own
 * session id (the caller and the beneficiary of the completion nudge are the same session), so it needs
 * none of the dead-owner reconciliation the "merge" kind does — there is no cross-session ownership split
 * to reconcile when a key's only possible caller is the session named by the key itself.
 *
 * EVICT-ON-SETTLE (not a TTL): the entry is deleted from the map the MOMENT it settles (inside the
 * `run().then/.catch` callback in `attach()`), not merely once someone happens to consume it. This closes
 * two real bugs a TTL-based reap would only paper over: (a) a slow op that settled but was never
 * re-polled would otherwise surface FOREVER via `peek()`/`listByManager()` — for a merge that means
 * `pendingMerge` stays non-null after the merge is done (contradicts "non-null = still running"); for a
 * spawn it means the placeholder row lingers ALONGSIDE the real worker row `spawnWorker` inserted once it
 * settled (duplicate/over-count) — or, on a FAILED spawn, lingers forever as a phony `processState:
 * "starting"` that never reports the failure; (b) an unbounded map leak on a long-running daemon. A
 * concurrent awaiter that is STILL racing `e.settle` when eviction happens is unaffected — it holds `e` by
 * reference, not by a live map lookup, so it reads the correct final state/result/error regardless. A
 * caller that arrives AFTER eviction (a genuine "no entry" state, indistinguishable from one that was
 * never started) safely re-invokes the real operation — safe because BOTH callers of this registry lean
 * on their OWN pre-existing idempotency: confirmWorkerMerge's ALREADY_MERGED re-derive-from-clean-index,
 * and spawnWorker's `liveSessionIdForTask` live-worker guard — neither of which this registry duplicates.
 *
 * @decision 27ea069e — DEAD-OWNER RECOVERY, the ONE exception to evict-on-settle-only: when a `run()`
 * invocation outlives its owning manager with no live caller left to receive its outcome, `evictDeadOwner()`
 * force-removes the entry ahead of settlement so a fresh `attach()` can start a genuinely new invocation.
 *
 * @decision d1aee5f1 — RETAINED TERMINAL VIEW: never read a settled op's absence from `peek()` as "nothing
 * ever ran" — evict-on-settle means a `key` with no `opts.retainMs` opt-in reverts to nothing shown the
 * instant it settles, by design; `retainMs` opts a `key` into a brief post-settle window instead.
 *
 * @decision 33172f01 — never let a `key` miss on `entries` mean "nothing outstanding, safe to re-run for
 * real": check the retained-view cache first, or an accidental duplicate re-confirm can re-run for real
 * against a worktree/branch the first call already tore down. `opts.bypassRetained` is the escalation opt-out.
 *
 * @decision 79b0ee52 — never gate an `ok:false` (thrown error) retained hit with `opts.isRetainedResultUsable`
 * — an error carries no analogous staleness signal, and re-serving it is the SAFER choice (a throw can
 * strike mid-mutation; re-running risks compounding unknown state). It applies only to `ok:true` hits.
 *
 * @decision 1555e361 — UNTIL-SUPERSEDED VERDICT CACHE: never let a merge poll re-run the gate once the
 * TTL'd `retained` window closes — `opts.retainVerdictUntilSuperseded` opts a `key` into a SEPARATE,
 * never-expiring cache instead; an unrequested second run can launder a rejected branch into a merge.
 *
 * ⚠️ THE HARDCODED EXCEPTIONS (`NEVER_CACHED_OUTCOMES`, see its own top-level doc): `attach()` checks
 * the classified outcome string directly, both at this write and at the TTL'd `retained` read a few lines
 * below, rather than adding a new per-call opt for either.
 * @decision 171297dc — `"cancelled"` is not a verdict (no gate ever ran): never cache or replay it — a
 * manager's documented "just re-call" retry would be handed the same stale cancellation forever.
 * @decision 99a1cf6f — `"stale-base"` is a real, resolved verdict about canonical MAIN, not the branch:
 * `verdictIdentity` only tracks the branch, so this must never be replayed from either cache either.
 *
 * @decision 1555e361 — IDENTITY-GATED SUPERSEDE: never serve a cached verdict whose freshly-resolved
 * identity mismatches the one recorded at settle — that's a genuine MISS, skipping the TTL'd fallback too.
 * Never set `opts.identityOptional` merely because a git ref failed to resolve — only when divergence is impossible.
 */
export class PendingOpRegistry {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly retained = new Map<string, RetainedView>();
  /** See the class doc's "UNTIL-SUPERSEDED VERDICT CACHE" section. PROCESS-LOCAL, NOT PERSISTED — cleared
   *  on every daemon restart (see that section's own boundary note). Bounded the same way
   *  `lastWorkerGateCheck` (SessionService) is: one small entry per `key` that has ever opted in and
   *  settled at least once, never explicitly purged — an accepted, tiny, long-running-daemon leak, not a
   *  gap to fix. */
  private readonly untilSupersededVerdicts = new Map<string, UntilSupersededVerdict>();
  /** Verdict of an op that ITSELF latched a canonical-repo quarantine; process-local.
   *  @decision 6f5a5505 — never fold `"quarantined"` out of `NEVER_CACHED_OUTCOMES`; serve only while that exact latch stands. */
  private readonly quarantineRaiserVerdicts = new Map<string, { opId: string; repoPath: string; identity: string; value: unknown }>();
  /** Card 89539537 — see {@link awaitSettleByOpId}'s own doc. Keyed by `opId` (unique per real
   *  invocation), NOT `key` — unlike `retained`/`untilSupersededVerdicts` above, this is not a cache for a
   *  FUTURE caller under the same `key` and is never gated on `NEVER_CACHED_OUTCOMES`/`retainMs`/
   *  `retainVerdictUntilSuperseded`: every real settle writes here unconditionally, so the ONE caller
   *  holding this exact opId can always recover its own op's raw outcome. Self-evicts after
   *  {@link SETTLE_BY_OPID_RETENTION_MS}. */
  private readonly settledByOpId = new Map<string, { ok: true; value: unknown } | { ok: false; error: unknown }>();
  /** Settled values of ops minted with `opts.replayByOpId`, for {@link joinOnly}; process-local, one per op until
   *  {@link forget}. A thrown op has none. */
  private readonly replayable = new Map<string, { repoPath: string; value: unknown; identity: string | undefined }>();

  /** Card 89539537 — write-once-per-opId, unconditional (see `settledByOpId`'s own doc for why this is
   *  deliberately NOT identity-guarded the way the `retained`/`untilSupersededVerdicts` writes just below
   *  are: a dead-owner-evicted op's late settle still legitimately ran for real under ITS OWN opId, and the
   *  one caller who was handed that exact opId deserves to see it, independent of whatever replaced it
   *  under the shared `key`). */
  private recordQuarantineRaiser(key: string, opId: string, repoPath: string, identity: string | undefined, value: unknown): void {
    this.quarantineRaiserVerdicts.delete(key);
    // STRUCTURAL attribution: the quarantine entry itself carries the op that raised it, so an op that merely
    // ENCOUNTERED someone else's latch (or whose raise folded into an earlier entry) records nothing.
    if (identity === undefined || !quarantineHeldByOp(repoPath, opId)) return;
    this.quarantineRaiserVerdicts.set(key, { opId, repoPath, identity, value });
  }

  /** The raiser's verdict for `key`, only while that exact latch is still in force and `identity` matches
   *  the one it settled under (an undefined identity never matches). A cleared/replaced latch drops the record. */
  private servableQuarantineRaiser(key: string, identity: string | undefined): { opId: string; value: unknown } | undefined {
    const rec = this.quarantineRaiserVerdicts.get(key);
    if (!rec) return undefined;
    if (!quarantineHeldByOp(rec.repoPath, rec.opId)) { this.quarantineRaiserVerdicts.delete(key); return undefined; }
    return identity !== undefined && identity === rec.identity ? rec : undefined;
  }

  private recordSettleByOpId(opId: string, outcome: { ok: true; value: unknown } | { ok: false; error: unknown }): void {
    this.settledByOpId.set(opId, outcome);
    setTimeout(() => { this.settledByOpId.delete(opId); }, SETTLE_BY_OPID_RETENTION_MS).unref?.();
  }

  /** Read-only, NEVER consumes — for surfacing (worker_list's `pendingMerge` field). Returns a RUNNING
   *  op's view, or — if `key` has no running entry but a not-yet-expired RETAINED terminal view (see the
   *  class doc's "RETAINED TERMINAL VIEW" section; only `attach()` calls that opted into `retainMs` ever
   *  populate this) — that view instead, PROJECTED down to a bare `PendingOpView` via the SAME allowlist
   *  {@link projectView} uses for a running entry, so its internal-only fields (`expiresAt`, `rawOutcome`)
   *  can never leak onto a caller-facing surface (worker_list/worker_status/`/api/sessions` all spread this
   *  verbatim) even if a future field is added to `RetainedView` — an allowlist can't forget to exclude
   *  something new the way a denylist destructure could. Otherwise undefined, lazily evicting an expired
   *  retained view as a side effect so a stale one is never handed out. */
  peek(key: string): PendingOpView | undefined {
    const e = this.entries.get(key);
    if (e && e.state === "running") return projectView(e);
    const r = this.retained.get(key);
    if (!r) return undefined;
    if (Date.now() >= r.expiresAt) { this.retained.delete(key); return undefined; }
    return projectView(r);
  }

  /** Write `fresh`'s just-settled state (plus its RAW outcome — see `RetainedView.rawOutcome`) into the
   *  retained-view cache for `retainMs`, then self-evict via a timer — called ONLY from inside `attach()`'s
   *  identity-guarded settle callback (so an orphaned dead-owner op's late settle, whose identity check
   *  already failed, never reaches here — see the class doc). The timer's own delete is identity-guarded
   *  against the `RetainedView` OBJECT this call installs (not just the key), so a NEWER retained view a
   *  successor op writes under the same key before this timer fires survives it untouched. Under NORMAL
   *  scheduling this guard's false branch is effectively unreachable post-card-33172f01 (`attach()`'s own
   *  dedupe means a genuinely second real op for one key can only start once the first's retained view has
   *  expired) — but `attach()`'s expiry check and this timer race the SAME clock independently, so under
   *  real event-loop congestion (long synchronous handlers delaying this timer's callback) a fresh op COULD
   *  still start while the old entry is technically present; keep this guard even though no current test
   *  exercises that skew. */
  private retain(key: string, fresh: PendingOpView, retainMs: number, rawOutcome: RetainedView["rawOutcome"], identity?: string): void {
    const entry: RetainedView = { ...fresh, expiresAt: Date.now() + retainMs, rawOutcome, identity };
    this.retained.set(key, entry);
    setTimeout(() => {
      if (this.retained.get(key) === entry) this.retained.delete(key);
    }, retainMs).unref?.();
  }

  /** @decision 656e326f — never re-derive this decision a second time outside `attach()`; a second caller
   *  (e.g. an ownership guard) must call this SAME helper, or its copy can silently drift from attach()'s. */
  private usableRetainedHit<T>(key: string, isRetainedResultUsable?: (value: T) => boolean): RetainedView | undefined {
    const hit = this.retained.get(key);
    if (!hit || Date.now() >= hit.expiresAt || NEVER_CACHED_OUTCOMES.has(hit.outcome ?? "")) return undefined;
    const usable = !hit.rawOutcome.ok || !isRetainedResultUsable || isRetainedResultUsable(hit.rawOutcome.value as T);
    return usable ? hit : undefined;
  }

  /** @decision 656e326f — running + TTL-retained only; not valid for keys using
   *  retainVerdictUntilSuperseded/bypassRetained. See the decision record's "Round 2" for why this exists. */
  peekAttachable<T>(key: string, opts?: { isRetainedResultUsable?: (value: T) => boolean }): PendingOpView | undefined {
    const e = this.entries.get(key);
    if (e && e.state === "running") return projectView(e);
    const hit = this.usableRetainedHit<T>(key, opts?.isRetainedResultUsable);
    return hit ? projectView(hit) : undefined;
  }

  /** @decision d240fceb — never consult identity here; never widen this into a general-purpose cache read.
   *
   *  Read-only peek into `untilSupersededVerdicts`, keyed exactly like `attach()`'s own cache. Returns the
   *  cached value ONLY for an `ok:true` settled verdict under `key` — `undefined` for no entry, an
   *  `ok:false` (thrown-error) entry, or a still-RUNNING op (reads `untilSupersededVerdicts` alone, never
   *  `entries`). No side effects: no eviction, no owner check, no `bypassRetained` interaction, no write. */
  peekUntilSupersededVerdictValue<T>(key: string): T | undefined {
    const v = this.untilSupersededVerdicts.get(key);
    return v && v.rawOutcome.ok ? (v.rawOutcome.value as T) : undefined;
  }

  /** Wait UP TO `ms` for the op keyed `key` to leave "running" state — the bounded settle-wait
   *  `gate_cancel` (card 8d585277) needs after asking an already-running gate to stop: a manager-facing
   *  tool call must answer promptly, never hang for however long the underlying `gateTimeoutMs` backstop
   *  might take if the kill is never verified. Returns `true` immediately if there's nothing running under
   *  `key` at all (already settled, or never existed) — nothing to wait for. Mirrors the SAME
   *  `Promise.race(e.settle, <timer>)` shape `attach()` itself races against its own `waitMs`, rather than
   *  inventing a second concurrency primitive — but via `clearableSleep` (164f7915 Round 4), which clears
   *  its timer on either race outcome, since this caller can pass a multi-minute `ms`. Never consumes
   *  (does not evict/read `result`/`error`) — the caller that eventually calls `attach()`/`peek()` still
   *  gets the real settled value normally. */
  // @decision 59986602 — `extraSignal` (optional, additive) folds a caller's own abort into this SAME
  // race, so this call's internal timer is cleared instead of dangling for up to `ms` after a caller moves on.
  async waitBriefly(key: string, ms: number, extraSignal?: Promise<unknown>): Promise<boolean> {
    const e = this.entries.get(key);
    if (!e || e.state !== "running") return true;
    const timeout = clearableSleep(ms);
    try { await Promise.race(extraSignal ? [e.settle, timeout.promise, extraSignal] : [e.settle, timeout.promise]); } finally { timeout.clear(); }
    return e.state !== "running";
  }

  /** Read-only listing of every RUNNING `kind` op owned by `managerSessionId` — for worker_list's
   *  pending-spawn placeholder rows (a pending spawn has no worker row yet to hang `peek()` off of, so
   *  worker_list enumerates by manager instead of by a per-worker key). Settled ops are excluded (evicted
   *  on settle — see the class doc), so a spawn that already landed a real worker row, or already failed,
   *  never shows a phantom/stale placeholder alongside or instead of the real outcome. Never consumes. */
  listByManager(managerSessionId: string, kind: PendingOpKind): PendingOpView[] {
    const out: PendingOpView[] = [];
    for (const e of this.entries.values()) {
      if (e.kind === kind && e.managerSessionId === managerSessionId && e.state === "running") out.push(projectView(e));
    }
    return out;
  }

  /** Read-only listing of every RUNNING `kind` op regardless of owning manager — for the dead-owner
   *  recovery sweep (SessionService.reconcileDeadOwnerMergeOps / confirmWorkerMergeTracked), which needs
   *  to check EVERY outstanding op's `managerSessionId` against current session state, not just one
   *  manager's own. Never consumes (mirrors peek()/listByManager()). */
  listAllOfKind(kind: PendingOpKind): PendingOpView[] {
    const out: PendingOpView[] = [];
    for (const e of this.entries.values()) if (e.kind === kind && e.state === "running") out.push(projectView(e));
    return out;
  }

  /** Force-remove a RUNNING entry keyed `key`, WITHOUT waiting for its `run()` to settle — the dead-owner
   *  recovery path (see the class doc's "DEAD-OWNER RECOVERY" note and SessionService's
   *  `confirmWorkerMergeTracked`/`reconcileDeadOwnerMergeOps`): once the op's owning manager session is
   *  confirmed gone (exited/archived/missing), nothing will ever consume this op's outcome through the
   *  normal attach()/settle path — the caller that could receive it no longer exists — so a fresh caller
   *  must be able to start a NEW invocation under the SAME key instead of dedup-attaching to (or
   *  spin-polling) one that can never be delivered. Returns `false` (no-op) if there's no RUNNING entry
   *  for `key` — e.g. it already settled naturally in the race, or there was never one. Never touches a
   *  settled entry (already evicted on settle — see the class doc), so this can't resurrect/duplicate a
   *  result that already landed.
   *
   *  @decision 27ea069e — ACCEPTED TRADEOFF: this can only remove the MAP ENTRY, never cancel the orphaned
   *  `run()` itself — the old op's real work keeps executing in the background, unreachable, until it
   *  settles on its own, harmlessly (the identity-guarded delete can only clear its own, already-detached entry). */
  evictDeadOwner(key: string): boolean {
    const e = this.entries.get(key);
    if (!e || e.state !== "running") return false;
    this.entries.delete(key);
    return true;
  }

  /** @decision 94725dcb — `undefined` is the ONLY value treated as "no check requested" (the untyped-test
   *  permissive path); a present-but-malformed `owner` fails closed same as a real `isOwner() === false`. */
  private evaluateOwner(owner: OwnerCheck | undefined, existing: PendingOpView | undefined): { allowed: true } | { allowed: false; error: unknown } {
    if (owner === undefined) return { allowed: true };
    // Card 94725dcb CR (M3/N1): `in` throws TypeError on a non-object RHS (null, a string, a number) —
    // guard BEFORE either `in` check, or a malformed-but-not-object owner crashes the caller instead of
    // hitting the documented fail-closed refusal below.
    if (typeof owner !== "object" || owner === null) {
      return { allowed: false, error: new Error("PendingOpRegistry.attach(): malformed owner check — not an object; refusing by default") };
    }
    if ("exempt" in owner && owner.exempt === true) return { allowed: true };
    if ("isOwner" in owner && typeof owner.isOwner === "function" && typeof owner.refuse === "function") {
      return owner.isOwner(existing) ? { allowed: true } : { allowed: false, error: owner.refuse(existing) };
    }
    return { allowed: false, error: new Error("PendingOpRegistry.attach(): malformed owner check — neither a valid {exempt:true,...} nor {isOwner,refuse} shape; refusing by default") };
  }

  /**
   * Attach to (or start) the op for `key`. NO entry exists yet AND no live retained result for `key` either
   * → `run()` is invoked exactly once, SYNCHRONOUSLY registering the entry BEFORE `run()`'s first internal
   * `await` (same no-await window as the old Set-based claim this generalizes — see the ATOMICITY PROOF
   * comment at spawnWorker's call site). An entry ALREADY exists (a retry, or a fresh call that raced in
   * first) → `run()` is NOT invoked again; this call just races the EXISTING op's settlement — so two
   * callers can never trigger two real invocations for the same key. NO entry exists but a live, unexpired
   * RETAINED result does (a re-call landing within `opts.retainMs` of the prior invocation's settle — see
   * the class doc's "RETAINED TERMINAL VIEW" section) → also no new invocation: that cached outcome is
   * returned directly as a settled `AttachResult`, just as if this call had raced the original op's own
   * settlement.
   *
   * Either way, races the op's settlement against `waitMs`: settles in time → the settle callback has
   * ALREADY evicted the entry (see the class doc) — this call just reads the final state/result/error off
   * its own `e` reference and returns it (served exactly once per real invocation, mirroring inbox_pull's
   * consume-on-read); still running at the deadline → returns the PENDING view WITHOUT consuming (the op
   * keeps running in the background; a later call — retry or poll — attaches again, or `peek()`/
   * `listByManager()` surfaces it read-only).
   *
   * `onSettledAfterPending`, when given, fires EXACTLY ONCE — from inside the op's own terminal settle
   * callback (never from a caller's fast path) — but ONLY if this key was actually surfaced to some caller
   * as `{settled:false}` first. A call that observes the op resolve within its own `waitMs` already has the
   * outcome inline and needs no push; a call that was told "pending" may never come back to poll again, so
   * the terminal callback is the one delivery path guaranteed to fire for it. Only the FIRST (entry-creating)
   * call's callback is ever wired — later attach() calls on the same in-flight key pass their own callback
   * closure too, but it's a no-op (the entry already exists, so `run()`/its `.then` are not re-registered);
   * this is harmless as long as callers derive equivalent callback content from the same key (true here).
   *
   * `run` is handed this op's own `opId` (minted BEFORE `run()` starts, so it's stable across the whole
   * invocation) — a caller whose result carries a manager-facing correlation signal (e.g.
   * `confirmWorkerMergeTracked`'s `[loom:merge-*]` nudges, card 369d8824) threads it through so an async
   * completion push can be matched back to the SAME `opId` the caller was handed in its own `{status:
   * "pending", opId}` response. `onSettledAfterPending` is handed the same `opId` for the same reason —
   * covers the `{ok:false}` branch too, which has no `value` of its own to carry one.
   *
   * `opts.classifyOutcome`/`opts.retainMs` (see the class doc's "RETAINED TERMINAL VIEW" section) are both
   * optional and independent of everything above: they run AFTER the existing identity-guarded
   * delete+nudge logic, inside the SAME identity-guarded branch, so an orphaned dead-owner op's late settle
   * (identity check already fails) never classifies or retains either. `classifyOutcome` alone (no
   * `retainMs`) just stamps `outcome` on the terminal `AttachResult` value this call itself returns/awaits
   * — harmless but pointless without retention, since nothing else would ever observe it once evicted.
   * `outcome` is ordinarily just caller-chosen display vocabulary this registry never reasons about — see
   * `PendingOpOutcome`'s own doc — with hardcoded exceptions (`NEVER_CACHED_OUTCOMES`, this file's own
   * top-level doc for the shared reason): a classified outcome of exactly `"cancelled"` (card 171297dc), `"not-your-worker"` (card 6325bc74), `"worktree-dirty"` (card 975c774b), `"gate-tip-moved"` (cards 975c774b, c59165b8, d099087f) or
   * `"stale-base"` (card 99a1cf6f) also gates BOTH `retainVerdictUntilSuperseded`'s write and the TTL'd
   * `retained` map's dedupe-serve (see the class doc's "UNTIL-SUPERSEDED VERDICT CACHE" section) — neither
   * is a verdict worth replaying to a later re-call, for its own distinct reason (see `NEVER_CACHED_OUTCOMES`).
   * Every existing caller whose `classifyOutcome` never returns either exact string (or omits it) is
   * unaffected; `confirmWorkerMergeTracked`'s own `classifyOutcome` already maps a cancelled merge confirm
   * to `"cancelled"` (predates this card, unchanged) and now maps a stale-base rejection to `"stale-base"`,
   * so this closes both traps with no OTHER caller-side change at all.
   *
   * @decision 33172f01 — never widen the retention-window dedupe key to include `run`'s actual args (it's
   * `key`-only by design, to keep the RUNNING-op dedupe from forking into concurrent real invocations) — a
   * caller with a one-shot escalation (e.g. `forceRemoveWorktree`) needs `opts.bypassRetained` instead.
   *
   * `opts.retainVerdictUntilSuperseded` (card 1555e361 — see the class doc's "UNTIL-SUPERSEDED VERDICT
   * CACHE" section for the full incident/rationale, INCLUDING its process-local/not-persisted boundary):
   * opts a `key` INTO the separate, never-expiring `untilSupersededVerdicts` dedupe IN ADDITION TO (never
   * instead of) the ordinary `retainMs`-bounded `retained` check above — both are consulted on a miss
   * against `entries`, the until-superseded cache first. `opts.bypassRetained` gates BOTH reads identically
   * (a forceful re-call skips every cached answer, either map, and always mints fresh) — there is no
   * separate bypass flag for the until-superseded map. Independent of `retainMs`/`classifyOutcome`: a
   * caller can opt into this dedupe with or without also wanting the TTL'd display view:
   * `confirmWorkerMergeTracked` wants BOTH (`retainMs` for worker_list's brief terminal fill, this for the
   * actual safety-critical re-call dedupe). Omit it (every call site except the merge one, today) and
   * behavior is byte-identical to before this existed.
   *
   * `opts.verdictIdentity` (card 1555e361 CR follow-up — see the class doc's "IDENTITY-GATED SUPERSEDE"
   * section): meaningful ONLY alongside `opts.retainVerdictUntilSuperseded`; ignored otherwise. An opaque
   * caller-supplied string (for merge: the branch's freshly-resolved HEAD sha) — the cache read above
   * requires THIS call's identity to match the identity recorded at the cached verdict's OWN settle time; a
   * mismatch is a MISS (falls through to a fresh mint, bypassing the TTL'd `retained` fallback too — see
   * the class doc for why).
   *
   * @decision 3a460d4a — omitting it (or an unresolvable identity falling back to `undefined`) is ALSO a
   * miss, never a match: `undefined` never matches `undefined` here. A caller that genuinely wants the
   * comparison skipped has `opts.identityOptional` for exactly that, explicitly.
   *
   * `opts.identityOptional` (card 1555e361 CR follow-up, Round 2 — the finalized-worker false-mismatch):
   * a PER-CALL override that skips the identity comparison entirely and trusts the cached verdict
   * REGARDLESS of `verdictIdentity` (as if it weren't given at all, on this one call). Needed because "the
   * identity this call can currently resolve" and "the identity the cached verdict was written against" can
   * genuinely diverge WITHOUT anything new having happened — e.g. for merge, a SUCCESSFUL confirm deletes
   * the branch as part of its own completion, so a later re-call literally cannot re-derive the SAME sha it
   * validated; comparing them would misclassify a pure poll as "different input" and mint a wasted (though
   * still safe — see the class doc) fresh op. The caller decides this PER CALL from context the registry
   * itself has no way to know (for merge: the worker's task has already reached its terminal lane — see
   * `confirmWorkerMergeTracked`'s own resolution) — set it ONLY when that context makes a genuine identity
   * change structurally impossible, never as a blanket escape hatch, or it silently re-opens the exact trap
   * `verdictIdentity` exists to close.
   * `bypassRetained` (a per-CALL, caller-decided-in-advance escalation), this is a per-VALUE predicate
   * evaluated against the cached `ok:true` outcome itself, at read time. A retention hit whose own settled
   * value already told an earlier caller it was unusable (e.g. `runWorkerGate`'s `headCurrent:false` — the
   * worktree moved WHILE that run was executing) has nothing to protect by being handed back again: unlike
   * the merge-op precedent the base retention dedupe exists to serve (avoiding a real re-run against an
   * already-torn-down worktree), there is no correctness value in re-serving a result the caller has
   * already been told to discard. When given and it returns `false` for the cached value, THIS call's read
   * is treated as a miss — falls through to the same fresh-mint path as a genuine cache miss below — while
   * the cache is still WRITTEN on every settle exactly as always (this predicate only gates the READ,
   * mirroring `bypassRetained`'s own read/write split). Never consulted for an `ok:false` (thrown error)
   * retained hit — an error carries no analogous staleness signal, so those are unaffected. Re-serving one
   * is also the SAFER choice, not merely the default: for merge, a throw can strike after the squash
   * already landed, so re-running risks compounding an unknown mid-mutation state; for gate, this window
   * answers whether an already-kicked-off run finished, not whether to retry. Omit it (every call site
   * except `runWorkerGate`, today) and behavior is byte-identical to before this existed — a retained hit
   * is always usable.
   *
   * SINGLE-FLIGHT UNDER REPEATED REJECTION: this predicate only changes which VALUES pass the retained-hit
   * check above — it never touches the RUNNING-entry branch at the top of this method. So even a caller
   * that keeps re-calling against a persistently-contaminated key (the worktree keeps moving) can never
   * mint two CONCURRENT real invocations: the first rejecting call falls through and synchronously
   * registers a fresh `entries` row (the same no-await window the ATOMICITY PROOF above already relies on)
   * before any `run()` internals ever `await`; every other call arriving before that fresh op settles finds
   * a RUNNING entry and attaches to it via the ordinary dedupe, never re-evaluating the (already-superseded)
   * retained cache at all. Worst case is still exactly one real invocation in flight per `key` at a time —
   * this predicate can only remove a wasted cache-hit round-trip, never add a concurrent one.
   *
   * `opts.onSurfacedPending` (card edc1ec12 — the restart-orphan signaling gap): fired SYNCHRONOUSLY, from
   * inside THIS call's own `if (e.state === "running")` branch below, the instant this call is about to
   * return `{settled:false}` — i.e. exactly (and only) when a caller is actually told "pending". A caller
   * durably persisting that fact (so a real process death before the eventual settle can still be
   * reconciled at boot — see SessionService.reconcileOrphanedGateOps) needs this write to be strictly
   * ORDERED before any possible settle: because this hook runs inside the same synchronous branch that
   * requires `e.state === "running"`, and settling is exactly what flips `e.state` away from "running"
   * (inside the `.then`/`.catch` below), JS's run-to-completion semantics make it IMPOSSIBLE for the settle
   * callback to fire in between this check and this hook's call — so a caller's "write a durable marker
   * here, clear it in `onSettledAfterPending`" pairing can never observe the clear running before the
   * write. Fires on EVERY call that observes "still pending" (not just the entry-creating one, unlike
   * `onSettledAfterPending` below) — harmless for an idempotent upsert keyed by `opId`.
   */
  async attach<T>(
    key: string, kind: PendingOpKind, managerSessionId: string, waitMs: number, run: (opId: string) => Promise<T>,
    // @decision 94725dcb — never give `opts`/`onSettledAfterPending` their `?` back: `owner` (last
    // param, required) needs them non-optional first, or TS blocks a required param after an optional one.
    //
    // Both dropped `?` (now `X | undefined`, not optional) SOLELY so `owner` below can be a genuinely
    // REQUIRED TypeScript parameter — every existing production caller already passes both, so this is a
    // type-only change with no runtime effect for them. Untyped `.mjs` test callers are NOT tsc-checked
    // and can still omit any trailing argument exactly as before (JS supplies `undefined` for an omitted
    // param regardless of its TS annotation) — this is what makes `owner === undefined` reachable ONLY
    // from that untyped path, never from a `tsc`-checked caller.
    onSettledAfterPending: ((outcome: { ok: true; value: T } | { ok: false; error: unknown }, opId: string) => void) | undefined,
    opts: {
      retainMs?: number;
      classifyOutcome?: (outcome: { ok: true; value: T } | { ok: false; error: unknown }) => PendingOpOutcome;
      bypassRetained?: boolean;
      retainVerdictUntilSuperseded?: boolean;
      verdictIdentity?: string;
      identityOptional?: boolean;
      /** Card 8b1fb28f: derives the identity a genuine `ok:true` settle is CACHED under from the settled value
       *  itself, overriding `verdictIdentity` for that write ONLY when it returns a string. For merge, the
       *  minting call's `verdictIdentity` is read BEFORE the op's own pre-gate union-merge moves the branch tip,
       *  so for a forwarded branch it can name a commit the gate never ran on; the tip the FINAL gate attempt ran on
       *  is known only to the op itself and is captured pre-spawn. Absent / returns `undefined` (no gate-failed
       *  stamp: gate never ran, gate passed, error path, stamp dropped) → `verdictIdentity` stands,
       *  byte-identical to before. Never consulted for a re-call's own comparison (that is `verdictIdentity`). */
      identityFromValue?: (value: T) => string | undefined;
      isRetainedResultUsable?: (value: T) => boolean;
      /** Card 5e7ad920 — truthy for a cached `ok:true` value that must not be served now (either cache): the call runs
       *  for real and its {@link FreshMintInfo.reason} is `"parked-folder"`, or `"branch-moved"` where that is what was
       *  returned (card 5a432ac6). Unlike `bypassRetained`, per value. */
      rerunInsteadOfServing?: (value: T) => boolean | "branch-moved";
      /** Card b1fcb6a7 — gates the TTL'd `retained`-map WRITE (never the read) on an `ok:false` settle
       *  only: `undefined`/`true` (every existing caller) is byte-identical to before this opt existed —
       *  a thrown error still gets a brief retained view exactly like a success does (merge/gate legitimately
       *  want a re-call to see a genuine FAILED verdict too, not just a passed one). `false` skips the
       *  `retain()` call entirely for an `ok:false` settle, so a later call under the SAME key within the
       *  window finds no retained entry and mints a genuinely fresh op instead of replaying the error. Exists
       *  because `isRetainedResultUsable` (card 79b0ee52) is DELIBERATELY never consulted for an `ok:false`
       *  hit — re-serving a thrown error is the SAFER default when re-running risks compounding a mid-mutation
       *  state (merge/gate) — but `spawnWorkerTracked`'s own cap-rejection throw is a plain, safe-to-retry
       *  refusal with no mutation to compound, and the whole point of widening its window (card b1fcb6a7) was
       *  to let a LATER, now-legitimate re-spawn actually spawn once the cap slot frees — not to keep handing
       *  back a rejection that stopped being true the moment the slot did. Never touches the SEPARATE
       *  `untilSupersededVerdicts` write (`opts.retainVerdictUntilSuperseded`) — no current caller combines
       *  the two, and merge/batch's own `NEVER_CACHED_OUTCOMES` veto already covers their equivalent cases
       *  there. */
      retainErrors?: boolean;
      onSurfacedPending?: (op: PendingOpView, opId: string) => void;
      /** Fires SYNCHRONOUSLY, exactly once per genuinely fresh entry — right after it's minted (registered
       *  under `key`, opId assigned), strictly before `run()` is ever invoked. Unlike `onSurfacedPending`
       *  (which only fires for an op that loses its race against `waitMs`), this fires for EVERY fresh op,
       *  fast or slow — a caller durably recording "this op exists" (card e3e40167 — a fast op that settles
       *  within `waitMs` never surfaces pending, so `onSurfacedPending` alone can't be used to mint a durable
       *  row for it) needs a mint-time hook, not a surfaced-time one. Never fires on a retry that merely
       *  attaches to an already-running entry, and never on a retained-cache hit (no fresh entry is minted
       *  in either case). */
      onOpMinted?: (opId: string) => void;
      /** Fires from inside the SAME identity-guarded settle branch as the RETAINED-view write and
       *  `onSettledAfterPending` (see the class doc) — i.e. ONLY for the entry-creating call's own `run()`,
       *  and NEVER for an entry an `evictDeadOwner()` call force-removed (that op's late settle finds a
       *  different object under `key` and this branch is skipped entirely, by design — see the class doc's
       *  DEAD-OWNER RECOVERY note). UNLIKE `onSettledAfterPending`, fires regardless of `surfacedPending` —
       *  a caller that needs to know "this op is DONE" durably (as opposed to "a caller is owed an async
       *  nudge") needs both the fast and the surfaced-pending path covered, not just the latter. Fires
       *  BEFORE `onSettledAfterPending` in the same synchronous callback, so a caller pairing "mark settled
       *  here, push the terminal nudge there" sees its own durable state already updated by the time the
       *  nudge goes out. */
      onSettle?: (outcome: { ok: true; value: T } | { ok: false; error: unknown }, opId: string) => void;
      /** @decision 6f5a5505 — opts this key into the quarantine-raiser verdict replay (see
       *  {@link PendingOpRegistry.quarantineRaiserVerdicts}); `repoPath` is the canonical repo the op mutates. */
      quarantineRaiser?: { repoPath: string };
      /** Keeps this op's settled value readable by its opId through {@link PendingOpRegistry.joinOnly}. */
      replayByOpId?: { repoPath: string };
    } | undefined,
    owner: OwnerCheck,
  ): Promise<AttachResult<T>> {
    let e = this.entries.get(key) as Entry<T> | undefined;
    // OWNER CHECK — RUNNING ENTRY (card 94725dcb): decided before racing `waitMs` at all, so an
    // unauthorized caller is refused immediately rather than after waiting.
    if (e) {
      const decision = this.evaluateOwner(owner, projectView(e));
      if (!decision.allowed) return { settled: true, ok: false, error: decision.error };
    }
    if (!e) {
      // RETENTION-WINDOW DEDUPE (card 33172f01): no RUNNING entry for `key` — this could be a genuinely
      // fresh call, OR an accidental duplicate re-confirm landing WHILE the prior op's settled result is
      // still in its brief retained window (see `retain()`/the class doc's "RETAINED TERMINAL VIEW"
      // section). Check the retained cache FIRST (unless `opts.bypassRetained` — see its doc above): a
      // live, unexpired hit means some `run()` for this exact key already produced a definitive answer
      // moments ago — hand it back directly instead of minting a fresh entry and re-invoking `run()`. This
      // returns before any `fresh.settle` chain is created, so it can never re-trigger `onSettledAfterPending`
      // either — a within-window re-confirm on a FAILED/rejected op can't re-emit a duplicate completion
      // nudge. Bounded by the SAME `retainMs` timer that already governs the Board-facing retained view:
      // once it expires (and self-evicts), this check finds nothing and falls through to the normal
      // fresh-op path below exactly as before — a genuine retry after the window still runs for real.
      //
      // UNTIL-SUPERSEDED DEDUPE, CHECKED FIRST (card 1555e361 — see the class doc's "UNTIL-SUPERSEDED
      // VERDICT CACHE" section, INCLUDING its process-local/not-persisted boundary): for a `key` that
      // opted into `opts.retainVerdictUntilSuperseded`, a settle verdict never ages out of
      // `untilSupersededVerdicts` on its own — so this check alone is what makes a re-call landing AFTER
      // `retainMs` has already lapsed still safe, instead of falling through to the fresh-mint path below
      // and re-invoking `run()` for real. `opts.bypassRetained` gates this read identically to the TTL'd
      // one just below — a forceful re-call skips both. No usability-predicate gate ON THIS READ: a
      // CANCELLED or STALE-BASE settle (cards 171297dc / 99a1cf6f) never reaches this map in the first
      // place — the write below is itself gated on the classified `outcome` (see `NEVER_CACHED_OUTCOMES`,
      // this file's own top-level doc) — so there is nothing left here for a read-side gate to filter out.
      //
      // IDENTITY-GATED (card 1555e361 CR follow-up — see the class doc's "IDENTITY-GATED SUPERSEDE"
      // section): a cache hit only counts as a HIT when THIS call's `opts.verdictIdentity` is a DEFINED
      // string that matches the identity recorded at the cached verdict's OWN settle time, OR
      // `opts.identityOptional` says the comparison doesn't apply to this call at all (see that opt's own
      // doc — the finalized-worker false-mismatch this ROUND 2 fixes).
      //
      // @decision 3a460d4a — `undefined` never matches `undefined` here: a caller's own unresolvable
      // identity must fail closed to a fresh mint, never dedupe-hit a stale verdict. `identityOptional` is
      // the one sanctioned way to skip the comparison, explicitly, per call.
      //
      // A genuine mismatch is a MISS: `untilSupersededMiss` below ALSO skips the TTL'd `retained` fallback
      // just past this block, because that map was written at the exact same (now-stale) settle and would
      // otherwise silently serve the identical wrong answer for its own few-second window — a mismatch here
      // must fall all the way through to a fresh mint, not merely to the next cache.
      // `priorVerdict` is read UNCONDITIONALLY whenever this `key` opted in — even under `bypassRetained`,
      // which only gates whether it's SERVED (below), never whether it's LOOKED AT. A plain `Map.get` has
      // no side effect, so this costs nothing and is what lets a FORCED fresh mint still report what it
      // superseded (card 615967c5's `FreshMintInfo.priorIdentity`) instead of only a mismatched one.
      // @decision 6f5a5505 — checked BEFORE the fresh mint (and so before any quarantine refusal it would meet):
      // a same-key, same-identity re-call gets the op that raised the still-standing latch's own verdict.
      if (opts?.quarantineRaiser && !opts.bypassRetained) {
        const raised = this.servableQuarantineRaiser(key, opts.verdictIdentity);
        if (raised) {
          const decision = this.evaluateOwner(owner, undefined);
          if (!decision.allowed) return { settled: true, ok: false, error: decision.error };
          return { settled: true, ok: true, value: raised.value as T, cacheHit: { identity: opts.verdictIdentity, quarantineRaiser: true } };
        }
      }
      let untilSupersededMiss = false;
      const priorVerdict = opts?.retainVerdictUntilSuperseded ? this.untilSupersededVerdicts.get(key) : undefined;
      let refusedCached: false | true | "branch-moved" = false;
      const refused = (raw: { ok: boolean; value?: unknown }): boolean | "branch-moved" => (raw.ok && opts?.rerunInsteadOfServing?.(raw.value as T)) || false;
      if (priorVerdict && !opts?.bypassRetained) {
        refusedCached = refused(priorVerdict.rawOutcome);
        if (refusedCached === false && (opts?.identityOptional || (priorVerdict.identity !== undefined && priorVerdict.identity === opts?.verdictIdentity))) {
          // OWNER CHECK — UNTIL-SUPERSEDED HIT (card 94725dcb): `existing` is `undefined` here by
          // construction — this cache stores no `managerSessionId` (see OwnerCheck's own doc / the
          // decision record's named limitation). Harmless for every caller today, which doesn't consult it.
          const decision = this.evaluateOwner(owner, undefined);
          if (!decision.allowed) return { settled: true, ok: false, error: decision.error };
          // CACHE-HIT ANNOUNCEMENT (card 4aedde84 — the mirror of the FRESH-MINT REASON below): this branch
          // is a genuine cache hit — no run() invocation happens on this call at all — so the result is
          // tagged `cacheHit` instead of leaving the caller to infer "nothing ran" from the ABSENCE of
          // `freshMint` (the exact defect this card fixes). See CacheHitInfo's own doc for why this can
          // never coexist with `freshMint` on the same result.
          const cacheHit: CacheHitInfo = { identity: priorVerdict.identity };
          return priorVerdict.rawOutcome.ok
            ? { settled: true, ok: true, value: priorVerdict.rawOutcome.value as T, cacheHit }
            : { settled: true, ok: false, error: priorVerdict.rawOutcome.error, cacheHit };
        }
        untilSupersededMiss = true;
      }
      // RETAINED-HIT DECISION (card 656e326f, Round 2): extracted into `usableRetainedHit` so a second
      // caller (`peekAttachable`/`foreignSpawnGuard`) can ask the identical question — see that helper's
      // own doc for the expiry/NEVER_CACHED_OUTCOMES/usability logic it now owns.
      let retainedHit = (untilSupersededMiss || opts?.bypassRetained) ? undefined : this.usableRetainedHit<T>(key, opts?.isRetainedResultUsable);
      const retainedRefused = retainedHit ? refused(retainedHit.rawOutcome) : false;
      if (retainedRefused) { refusedCached = retainedRefused; retainedHit = undefined; }
      if (retainedHit) {
        // OWNER CHECK — TTL RETAINED HIT (card 94725dcb): `retainedHit` IS a `PendingOpView` (RetainedView
        // extends it), so a caller whose check depends on the existing op's own owner (spawn/revive) gets
        // real data here — this is what closes 656e326f's Round 2 bug for a settled-but-attachable view.
        const decision = this.evaluateOwner(owner, retainedHit);
        if (!decision.allowed) return { settled: true, ok: false, error: decision.error };
        // CACHE-HIT ANNOUNCEMENT (card 4aedde84) — same reasoning as the untilSupersededVerdicts hit
        // above: this TTL'd retained-view hit is also a genuine cache hit, no run() invocation this call.
        const cacheHit: CacheHitInfo = { identity: retainedHit.identity };
        return retainedHit.rawOutcome.ok
          ? { settled: true, ok: true, value: retainedHit.rawOutcome.value as T, cacheHit }
          : { settled: true, ok: false, error: retainedHit.rawOutcome.error, cacheHit };
      }
      // OWNER CHECK — FRESH MINT (card 94725dcb): nothing exists to serve, `existing` is `undefined`.
      // confirmWorkerMergeTracked's own check fires here unconditionally (it ignores `existing`), matching
      // 656e326f's original "refuse even with nothing in flight" behavior.
      {
        const decision = this.evaluateOwner(owner, undefined);
        if (!decision.allowed) return { settled: true, ok: false, error: decision.error };
      }
      // FRESH-MINT REASON (card 615967c5 — the cached-verdict-legibility fix): reaching this line means
      // BOTH cache reads above missed, so a genuinely new op is about to run — record WHY, purely for
      // reporting (this never feeds back into the decision above). `opts?.retainVerdictUntilSuperseded`
      // false/omitted (every kind but merge, today) leaves this `undefined` — byte-identical to before.
      // @decision 3a460d4a — a miss where either side's identity is `undefined` is `"identity-unresolved"`,
      // never `"identity-mismatch"`: the latter asserts two DEFINED identities differed, which is false
      // here and would mislead a caller's note into claiming a tip "moved" when nothing was ever resolved.
      const freshMint: FreshMintInfo | undefined = !opts?.retainVerdictUntilSuperseded
        ? undefined
        : refusedCached
        ? { reason: refusedCached === "branch-moved" ? "branch-moved" : "parked-folder", ...(priorVerdict?.identity !== undefined ? { priorIdentity: priorVerdict.identity } : {}) }
        : opts?.bypassRetained
        ? { reason: "forced",...(priorVerdict?.identity !== undefined ? { priorIdentity: priorVerdict.identity } : {}) }
        : untilSupersededMiss
        ? (priorVerdict?.identity === undefined || opts?.verdictIdentity === undefined)
          ? { reason: "identity-unresolved", priorIdentity: priorVerdict?.identity }
          : { reason: "identity-mismatch", priorIdentity: priorVerdict?.identity }
        : { reason: "genuinely-new" };
      const fresh: Entry<T> = {
        opId: randomUUID(), kind, key, managerSessionId, startedAt: new Date().toISOString(),
        state: "running", settle: Promise.resolve(), surfacedPending: false, freshMint,
      };
      this.entries.set(key, fresh);
      this.quarantineRaiserVerdicts.delete(key); // a fresh mint supersedes any raiser verdict under this key
      // MINT HOOK (card e3e40167): fires here, synchronously, before `run()` is ever invoked — see
      // `opts.onOpMinted`'s own doc for why this must be unconditional (not gated on surfacedPending like
      // onSurfacedPending below) and why it fires for every fresh entry, not just this one branch's own.
      // @decision 396d6602 — never leave a throwing onOpMinted's entry registered: roll it back before
      // rethrowing, or the key is stuck "running" forever with no run() to ever settle it.
      try {
        opts?.onOpMinted?.(fresh.opId);
      } catch (mintErr) {
        if (this.entries.get(key) === fresh) this.entries.delete(key);
        throw mintErr;
      }
      // IDENTITY-GUARDED delete (card 27ea069e CR finding): a bare `this.entries.delete(key)` here was
      // safe ONLY under the old invariant that a new entry could never be created under `key` while an
      // older one for that same key was still settling — evictDeadOwner breaks that invariant on purpose
      // (it force-removes a RUNNING entry so a fresh attach() can start a genuinely new op under the SAME
      // key while the evicted op's own `run()` is still executing in the background, unreachable but not
      // cancellable). Without this guard, that orphaned run's EVENTUAL settle would delete-by-key and wipe
      // out the SUCCESSOR entry that replaced it — clearing worker_list's pendingMerge mid-merge, losing
      // dedup, and letting a further retry start a THIRD concurrent confirmWorkerMerge on one worktree.
      // `this.entries.get(key) === fresh` confirms THIS settle's own entry is still the one installed under
      // `key` before mutating/deleting it — a superseded (evicted) op's late settle then finds a DIFFERENT
      // object there and does nothing, touching only its own (already-detached) `fresh` reference. Applied
      // to both the delete AND the `surfacedPending` push below, so an evicted op's late settle can't
      // spuriously surface a completion nudge against its successor's op either. The RETAINED-view write
      // (opts.retainMs) sits inside the SAME guarded branch for the identical reason — see the class doc.
      fresh.settle = run(fresh.opId).then(
        (value) => {
          fresh.state = "done"; fresh.result = value;
          fresh.outcome = opts?.classifyOutcome?.({ ok: true, value }); const settledIdentity = opts?.identityFromValue?.(value) ?? opts?.verdictIdentity;
          // Card 89539537 — see `settledByOpId`'s own doc: unconditional, never identity-guarded.
          this.recordSettleByOpId(fresh.opId, { ok: true, value });
          if (this.entries.get(key) === fresh) {
            this.entries.delete(key);
            if (opts?.retainMs) this.retain(key, projectView(fresh), opts.retainMs, { ok: true, value }, settledIdentity);
            // UNTIL-SUPERSEDED WRITE (card 1555e361): same identity-guarded branch as the TTL'd retain()
            // above, same reason (an evicted dead-owner op's late settle must never resurrect/overwrite a
            // live successor's verdict) — see the class doc's "UNTIL-SUPERSEDED VERDICT CACHE" section
            // (PROCESS-LOCAL, NOT PERSISTED — a daemon restart clears this map). A genuinely fresh op
            // settling later under the same key (reachable via opts.bypassRetained, OR — card 1555e361 CR
            // follow-up — via a mismatched opts.verdictIdentity, see "IDENTITY-GATED SUPERSEDE") reaches
            // this SAME line again and its `.set()` naturally supersedes this entry — no separate eviction
            // path needed. `opts` here is the MINTING call's own closure (a retry that merely attached never
            // re-registers this callback), so the identity stamped is exactly what was fresh at the moment
            // this specific run() was actually kicked off, never a later re-poller's.
            // NEVER_CACHED_OUTCOMES (cards 171297dc / 99a1cf6f): `fresh.outcome` (set two lines above, from
            // this SAME call's `classifyOutcome`) being `"cancelled"` or `"stale-base"` vetoes this write —
            // see this file's own top-level `NEVER_CACHED_OUTCOMES` doc. Every other classified outcome (or
            // no classifyOutcome at all) is unaffected — byte-identical to the unconditional write this line
            // used to be.
            if (opts?.retainVerdictUntilSuperseded && !NEVER_CACHED_OUTCOMES.has(fresh.outcome ?? "")) this.untilSupersededVerdicts.set(key, { rawOutcome: { ok: true, value }, identity: settledIdentity });
            if (opts?.quarantineRaiser && fresh.outcome === "quarantined") this.recordQuarantineRaiser(key, fresh.opId, opts.quarantineRaiser.repoPath, settledIdentity, value);
            if (opts?.replayByOpId) this.replayable.set(fresh.opId, { repoPath: opts.replayByOpId.repoPath, value, identity: settledIdentity });
            // @decision 396d6602 — never let a throwing onSettle reject this settle chain or skip the
            // delivery below: the verdict above is already final, log it loudly and move on.
            try {
              opts?.onSettle?.({ ok: true, value }, fresh.opId);
            } catch (onSettleErr) {
              console.error(`[pending-ops] onSettle threw for key=${key} opId=${fresh.opId} (op settled ok:true) — ignoring`, onSettleErr);
            }
            // @decision 396d6602 — same isolation, one hook further: a throwing onSettledAfterPending must
            // not reject this settle chain either.
            if (fresh.surfacedPending) {
              try {
                onSettledAfterPending?.({ ok: true, value }, fresh.opId);
              } catch (afterPendingErr) {
                console.error(`[pending-ops] onSettledAfterPending threw for key=${key} opId=${fresh.opId} (op settled ok:true) — ignoring`, afterPendingErr);
              }
            }
          }
        },
        (err) => {
          fresh.state = "failed"; fresh.error = err;
          fresh.outcome = opts?.classifyOutcome?.({ ok: false, error: err });
          // Card 89539537 — see `settledByOpId`'s own doc: unconditional, never identity-guarded.
          this.recordSettleByOpId(fresh.opId, { ok: false, error: err });
          if (this.entries.get(key) === fresh) {
            this.entries.delete(key);
            if (opts?.retainMs && (opts.retainErrors ?? true)) this.retain(key, projectView(fresh), opts.retainMs, { ok: false, error: err }, opts.verdictIdentity);
            // UNTIL-SUPERSEDED WRITE — mirrors the `ok:true` branch above, same doc, same
            // `NEVER_CACHED_OUTCOMES` veto — a thrown error CAN classify into a veto'd shape (card
            // 6325bc74: an ownership-refusal throw classifies as "not-your-worker" and is excluded here).
            if (opts?.retainVerdictUntilSuperseded && !NEVER_CACHED_OUTCOMES.has(fresh.outcome ?? "")) this.untilSupersededVerdicts.set(key, { rawOutcome: { ok: false, error: err }, identity: opts.verdictIdentity });
            // @decision 396d6602 — same isolation as the ok:true branch above: a throwing onSettle must
            // never reject this settle chain or skip the delivery below.
            try {
              opts?.onSettle?.({ ok: false, error: err }, fresh.opId);
            } catch (onSettleErr) {
              console.error(`[pending-ops] onSettle threw for key=${key} opId=${fresh.opId} (op settled ok:false) — ignoring`, onSettleErr);
            }
            // @decision 396d6602 — same isolation, one hook further: a throwing onSettledAfterPending must
            // not reject this settle chain either.
            if (fresh.surfacedPending) {
              try {
                onSettledAfterPending?.({ ok: false, error: err }, fresh.opId);
              } catch (afterPendingErr) {
                console.error(`[pending-ops] onSettledAfterPending threw for key=${key} opId=${fresh.opId} (op settled ok:false) — ignoring`, afterPendingErr);
              }
            }
          }
        },
      );
      e = fresh;
    }
    return this.awaitEntry(e, waitMs, opts?.onSurfacedPending);
  }

  /**
   * The running or settled op `opId` under `key`, and NOTHING else: never adds an entry, never runs anything.
   * `raisedStanding` = a raise of this op is in the quarantine that stands now (by raise token).
   *
   * @decision ba4a3a35 — a look with nothing there must leave the registry as it was; never fall through to `attach`.
   */
  joinOnly<T>(key: string, opId: string, waitMs: number):
    | { state: "running"; join: () => Promise<AttachResult<T>> }
    | { state: "settled"; value: T; identity: string | undefined; raisedStanding: boolean }
    | undefined {
    const e = this.entries.get(key) as Entry<T> | undefined;
    if (e && e.opId === opId && e.state === "running") return { state: "running", join: () => this.awaitEntry(e, waitMs, undefined) };
    const rec = this.replayable.get(opId);
    if (!rec) return undefined;
    return { state: "settled", value: rec.value as T, identity: rec.identity, raisedStanding: quarantineHeldByOp(rec.repoPath, opId) };
  }

  /** Drops a settled op's kept value: {@link joinOnly} no longer finds it. */
  forget(opId: string): void {
    this.replayable.delete(opId);
  }

  /** The end of every call that found or made an entry: wait `waitMs`, then answer pending or settled. */
  private async awaitEntry<T>(e: Entry<T>, waitMs: number, onSurfacedPending: ((op: PendingOpView, opId: string) => void) | undefined): Promise<AttachResult<T>> {
    if (e.state === "running") await Promise.race([e.settle, sleep(waitMs)]);
    if (e.state === "running") {
      e.surfacedPending = true;
      const view = projectView(e);
      onSurfacedPending?.(view, e.opId);
      // `e.freshMint` is read off the ENTRY (not the local `freshMint` computed above), so a caller who
      // merely attached to an already-running op — a poll, never having minted anything itself this call —
      // still sees the SAME reason the entry-creating call recorded. See the class doc + `Entry.freshMint`.
      return { settled: false, op: view, freshMint: e.freshMint };
    }
    return e.state === "done"
      ? { settled: true, ok: true, value: e.result as T, freshMint: e.freshMint }
      : { settled: true, ok: false, error: e.error, freshMint: e.freshMint };
  }

  /**
   * @decision 89539537 — never recover a `{settled:false}` op's verdict by re-invoking the production
   * closure that minted it; a NEVER_CACHED_OUTCOMES key legitimately re-mints a second real op on a
   * second call, and the caller would then report that wrong op's verdict as the first's.
   *
   * Scans the live `entries` for a RUNNING entry whose `opId` matches (this registry is keyed by `key`,
   * not `opId`); if found, awaits its `settle` (bounded by `timeoutMs`) and reads the verdict off that
   * reference. Otherwise falls back to the short-lived `settledByOpId` record. Returns `undefined` when
   * `opId` is unknown to both — never a fabricated verdict.
   */
  async awaitSettleByOpId<T>(opId: string, timeoutMs: number): Promise<{ ok: true; value: T } | { ok: false; error: unknown } | undefined> {
    for (const e of this.entries.values()) {
      if (e.opId !== opId) continue;
      if (e.state === "running") {
        // Card 89539537 CR follow-up: `clearableSleep` (not a bare `sleep`), mirroring `waitBriefly`'s own
        // pattern — when `e.settle` wins the race, the loser's timer must still be cleared, or it stays
        // armed (and keeping the process alive) for up to `timeoutMs` after this call has already resolved.
        const timeout = clearableSleep(timeoutMs);
        try { await Promise.race([e.settle, timeout.promise]); } finally { timeout.clear(); }
      }
      if (e.state === "running") return undefined;
      return e.state === "done" ? { ok: true, value: e.result as T } : { ok: false, error: e.error };
    }
    return this.settledByOpId.get(opId) as { ok: true; value: T } | { ok: false; error: unknown } | undefined;
  }
}

/** How long worker_spawn/worker_merge_confirm stay SYNCHRONOUS before degrading to a pending handle —
 *  comfortably under the client-side MCP timeout that trips on a real multi-minute gate run (Auditor
 *  b9515beb), comfortably above a typical fast merge/spawn. Below this, both tools return their EXACT
 *  today's-shape result; only a genuinely slow op degrades. */
export const SYNC_ATTACH_BUDGET_MS = 12_000;
