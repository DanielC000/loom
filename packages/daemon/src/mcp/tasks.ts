import { randomUUID } from "node:crypto";
import type { Task, TaskPriority, Question, QuestionType, QuestionState, BoardTask, DeferredItem, DeferredItemStatus, DeferredUntilEvent, TaskRelationView } from "@loom/shared";
import { DEFAULT_TASK_PRIORITY, resolveConfig, columnKeyForRole } from "@loom/shared";
import type { Db } from "../db.js";
import { resolveIdPrefix } from "../id-prefix.js";
import { taskRequestGetItem } from "./questionTool.js";
import { getTaskMergedInfoDetailed, type MergedCommitInfo } from "../git/worktrees.js";
import { resolveRepo, UnknownRepoKeyError } from "../projects/resolve-repo.js";
import { resolveRepoKeyOrError } from "../projects/repos.js";
import { checkTaskRepoKeyRebind } from "../projects/rebind.js";
import { findSuspectedDuplicate, type DuplicateMatch } from "./duplicateDetection.js";
import { spillTextIfLarge, SPILL_INLINE_BUDGET_CHARS } from "../spill.js";
import { checkTitleHtmlEntities, checkTitleConventionalType } from "../tasks/title-guard.js";
import { stripEscapeAndControlChars } from "../security/control-chars.js";
import { evaluateCardPolicies, dbPolicyEvidence, policyView } from "../orchestration/card-policy.js";
import {
  planTaskStructure, applyTaskPlan, hasStructureInput, buildRelationView, boardRollup, openBlockersByTask,
  type TaskStructureInput, type StructurePlan,
} from "../tasks/relations.js";
export { checkTitleHtmlEntities, checkTitleConventionalType } from "../tasks/title-guard.js";

// Task-tool business logic. EVERY function takes the projectId resolved SERVER-SIDE from the
// session id — the agent never passes a projectId, so cross-project access is impossible.

/**
 * A task/board row bolted with its git-derived ship state (card 9983eed6) — `null` when not proven
 * merged (never merged, landed outside the scan window, or a git read failure); see
 * {@link getTaskMergedInfo}'s fail-safe contract. Purely a RESPONSE-layer enrichment: not persisted, not
 * part of the `Task` DB row/type, so create/update payloads are unaffected.
 *
 * @decision 634edd2b — `mergedVerificationAtMerge` replaces the ambiguous raw `mergedVerification` field
 * here: it's frozen at merge time and can legitimately disagree with the live `merged.verification` below
 * once the branch is later deleted — never read the two as interchangeable.
 */
export type TaskWithMerged = Omit<Task, "mergedVerification" | "mergedStampSource"> & {
  merged: MergedCommitInfo | null;
  /**
   * See this type's own doc above — the persisted, at-merge-time-frozen sibling of `merged.verification`.
   * A solo squash-confirm always stamps `"content"`. A batch landing (`merge_batch`, card d6d40edd)
   * stamps `"pathset"` (its own `Loom-Worker-PathSet` digest landed) or `"trailer-only"` (that stamp
   * failed) for a freshly-landed branch on a `commitTrailers:"on"` project (the default) — but `null` for
   * one whose content was already present elsewhere in the batch's own ancestry (a `noop` landing reuses
   * an already-landed sha with no fresh stamp of its own), and `null` too for a batch landing on a project
   * with `orchestration.commitTrailers:"off"` (card 5933734e — neither trailer was ever written, so
   * neither tier has any evidence behind it). `null` here otherwise means either pre-`d6d40edd` batch
   * history, or a solo ALREADY_MERGED/boot-reconcile landing — all wait on the web board drawer's lazy
   * backfill (human-triggered, not agent-facing) to fill in from a live `merged.verification` read; never
   * read `null` as an anomaly.
   *
   * @decision e8d4fdc3 round 3 (card aa09a59a) — `"ledger"` can ALSO land here, never from the merge-time
   * stamp above: `resolveDeferredEffective`'s auto-clear persist write-throughs a blocker's live
   * `merged.verification`, including this tier — never read it as an anomaly either.
   */
  mergedVerificationAtMerge: "content" | "pathset" | "trailer-only" | "ledger" | null;
};

/**
 * Card 494332aa — the persisted tier, ONLY when a real landing wrote it. A tier cached by the drawer's lazy
 * backfill (`mergedStampSource` set) is a read-time scan result, never the landing's own verdict, so it
 * reads `null` here ("not recorded at merge") and the live `merged.verification` is the only tier shown.
 */
function atMergeVerification(v: Task["mergedVerification"], source: Task["mergedStampSource"]): TaskWithMerged["mergedVerificationAtMerge"] {
  return source ? null : (v ?? null);
}

/** The lightweight task row tasks_list returns by default — no body (the unbounded field). Carries
 *  `repoKey` (multi-repo epic 49136451) so a manager triaging the board can see which cards target a
 *  non-primary repo WITHOUT a per-card tasks_get — the same "summary hides a dispatch-relevant flag"
 *  gotcha already burned an orchestrator on `held`/`deferred`, and matters more here once repoKey drives
 *  worktree creation (phase 2). Also carries `deferred`/`deferredUntilTaskId` (card 793ac76d) so a
 *  manager triaging the board sees WHY a card is deferred without a per-card tasks_get. Also carries
 *  `held`/`heldBy` (card 245c0837) — `held` is the owner's SOLE brake (`worker_spawn` refuses a held
 *  card), and its prior absence here meant a default `tasks_list`/`list_all_tasks` read an owner-held
 *  card as indistinguishable from a plain actionable one. `heldBy` is server-stamped provenance, safe
 *  to project on a read; never accept it on a write. */
export type TaskSummary = Pick<TaskWithMerged, "id" | "title" | "columnKey" | "position" | "priority" | "updatedAt" | "merged" | "repoKey" | "deferred" | "deferredUntilTaskId" | "deferredStuck" | "deferredAt" | "deferredReason" | "held" | "heldBy" | "parentId">;

/**
 * {@link resolveMergedInfo}'s return: the git-derived ship state PLUS which repoKey was actually scanned
 * to produce it (card 1eebc46a, Code Review Minor 2) — `null` = primary, same convention as `Task.repoKey`
 * / `Task.mergedRepoKey`. Distinct from `task.repoKey` itself: this reports where the scan ACTUALLY ran,
 * which diverges from the task's own (possibly stale or since-retargeted) `repoKey` in exactly the case
 * that matters — a stale `UnknownRepoKeyError` degrade below resolves+scans PRIMARY, so `repoKey` here
 * correctly reads `null`, not the stale key the task still carries. A caller that persists ship-state
 * (the drawer's lazy backfill) MUST stamp THIS `repoKey`, never `task.repoKey` — stamping the task's own
 * field would silently disagree with the repo the `merged` sha was actually found on.
 */
export interface ResolvedMergedInfo {
  merged: MergedCommitInfo | null;
  repoKey: string | null;
  /**
   * Card 494332aa — `true` ONLY when `merged` is null because a readable, complete (non-truncated) scan found
   * no landing at all (see `getTaskMergedInfoDetailed`). `false` for every "could not see it" cause: no repoPath,
   * `includeMerged:false`, a missing/moved repo, a git error/timeout, a landing past the scan window, or any
   * trailer/ledger candidate that failed verification. A caller dropping a cached stamp MUST require this.
   */
  definitiveNegative: boolean;
}

/**
 * Resolve a project's git-derived merged state for one task, or `{merged:null, repoKey:null}` with no git
 * call for a vault-only project (no repoPath) OR when `includeMerged` is false (card f6753002) — the
 * latter lets a latency-sensitive, non-surfacing caller (the companion board) skip the enrichment
 * entirely rather than pay for a field it discards.
 *
 * Multi-repo epic (49136451) phase 1: resolves the task's TARGET repo via {@link resolveRepo} (its
 * `repoKey`, or the project's primary) instead of always reading `project.repoPath` directly. This is a
 * READ path every `tasks_get`/`tasks_list` call goes through, so a STALE `repoKey` (the registry entry
 * was removed after the task was written) must never break the read — `resolveRepo` throwing
 * {@link UnknownRepoKeyError} here is caught and degraded to the project's primary repo (logged, not
 * silent) rather than propagated, so one stale card can never take down a whole board read. The returned
 * `repoKey` reflects that degrade (reads `null`/primary, not the stale key) — see {@link ResolvedMergedInfo}.
 */
export async function resolveMergedInfo(db: Db, projectId: string, task: Pick<Task, "id" | "repoKey">, includeMerged = true): Promise<ResolvedMergedInfo> {
  if (!includeMerged) return { merged: null, repoKey: null, definitiveNegative: false };
  const project = db.getProject(projectId);
  if (!project || !project.repoPath) return { merged: null, repoKey: null, definitiveNegative: false };
  let repoPath: string;
  let resolvedKey: string | null;
  try {
    const resolved = resolveRepo(project, task);
    repoPath = resolved.path;
    resolvedKey = resolved.key === "primary" ? null : resolved.key;
  } catch (e) {
    if (e instanceof UnknownRepoKeyError) {
      console.warn(`[mcp/tasks] task ${task.id} has a stale repoKey (${e.repoKey}) not in project ${projectId}'s registry — falling back to the primary repo for ship-state`);
      repoPath = project.repoPath;
      resolvedKey = null; // degraded to primary — see this function's own doc
    } else {
      throw e;
    }
  }
  // @decision c13666c6 — branch-gone ledger gate; absent repoKey (degraded to primary above) scopes
  // the ledger to "primary" too, matching the repo this call is actually checking.
  const goneBranchLedger = db.getGoneBranchLedgerFacts(projectId, resolvedKey ?? "primary");
  // @decision e8d4fdc3 round 3 (card aa09a59a) — SAME scope as goneBranchLedger above; lets
  // getTaskMergedInfo fall back to the branch-keyed ledger read once its trailer scan misses.
  const workerTipLedger = db.getWorkerTipLedgerFacts(projectId, resolvedKey ?? "primary");
  const { merged, definitiveNegative } = await getTaskMergedInfoDetailed(repoPath, task.id, { goneBranchLedger, workerTipLedger });
  return { merged, repoKey: resolvedKey, definitiveNegative };
}

/**
 * {@link resolveDeferredEffective}'s return: the EFFECTIVE `deferred`/`deferredStuck` values a read
 * should present, plus whether either differs from the raw stored row (`autoCleared`/`stuckChanged`) —
 * a caller uses those to decide whether a write-through persist is warranted (see that function's own
 * doc for why this must be a genuine-TRANSITION guard, not an unconditional write on every read).
 */
export interface ResolvedDeferredState {
  deferred: boolean;
  autoCleared: boolean;
  /** Card 93669813 — see {@link Task.deferredStuck}'s own doc. Always `false` while `deferred` is `false`. */
  stuck: boolean;
  /** Whether `stuck` differs from the row's raw persisted `deferredStuck` — gates the write-through, same
   *  genuine-transition guard as `autoCleared` (fires on stuck→unstuck too, e.g. a reopened blocker). */
  stuckChanged: boolean;
  /** Card 3df86c87 — on an `autoCleared` transition: every blocker's git-derived merged state, so the persist
   *  step can stamp it on the blocker row (the same NoTouch cache-fill the drawer uses) and a plain `blocks`
   *  edge / `ready` read agrees with the release that just fired. Absent on every other outcome. */
  mergedBlockers?: Array<{ id: string; merged: MergedCommitInfo; repoKey: string | null }>;
}

/**
 * Card 793ac76d — derive a task's EFFECTIVE `deferred` state at read time from its optional
 * `deferredUntilTaskId` companion, WITHOUT persisting any new cached flag: when the row is `deferred:true`
 * and names a blocker task, the blocker's git-derived `merged` state is resolved the SAME way
 * {@link resolveMergedInfo} already resolves it for every row on this read (the SAME cached, bounded
 * per-repo git-log scan — this is one more O(1) map lookup against it, not a new git call) — a non-null
 * `merged` means the blocker has landed, so `deferred` reads `false` here.
 *
 * Returns `autoCleared:true` ONLY on a genuine `true → false` transition (the row's raw `deferred` was
 * true and this call resolved it to false) — never on a row that was already `deferred:false`, never on
 * a row with no `deferredUntilTaskId`, never on a still-blocked row. Callers use this to gate a
 * write-through persist (`db.updateTask(id, {deferred:false})`) to fire EXACTLY ONCE per real transition,
 * not on every subsequent read of an already-cleared row — an unconditional write-on-every-read would
 * write-storm every deferred card on every `tasks_list` poll and needlessly bump `updatedAt` repeatedly.
 *
 * A missing/cross-project/dangling blocker (deleted since being validly set, or somehow not on this
 * project — the set-time guard in {@link updateProjectTask} prevents the latter going forward, but a
 * read must still degrade safely for data written before that guard, or a blocker deleted afterward)
 * falls through to "stays deferred, no clear" — never throws, never silently drops the card's deferred
 * state.
 *
 * Card 93669813 — ALSO derives `stuck` (see {@link Task.deferredStuck}'s own doc for the full contract
 * and its deliberate fail-toward-visible false-positive route): `true` when the blocker is unreachable
 * (missing / cross-project — the same dangling case above) OR when it's sitting in the project's
 * `terminal`-role column while `merged` is still null (closed without ever producing a squash commit —
 * the doctrine-sanctioned 0-commit `done` outcome). `stuck` never flips `deferred` itself; it rides the
 * SAME blocker lookup and merged-state resolution already done for the auto-clear check above, so it
 * costs nothing extra when `deferred` is about to auto-clear anyway (that path returns `stuck:false`,
 * since a merged blocker was never stuck).
 *
 * ⚠️ `includeMerged:false` means `stuck` was NEVER MEASURED on this read, not `false` — never collapse
 * that into the genuine `!raw`/`!deferredUntilTaskId` "not stuck" branches: it would silently un-stick a
 * genuinely-stuck card the next time a latency-sensitive caller (the companion board) reads with it.
 * @decision 93669813
 *
 * Card 022659ac — MULTIPLE blockers: `deferredUntilTaskId` may be a bare id (legacy/single-blocker,
 * unchanged behavior below) or an array of ids. `deferred` auto-clears only once EVERY named blocker's
 * `merged` resolves non-null — a card genuinely blocked on two things is not unblocked by one of them
 * landing. `stuck` is the OR across all of them: any ONE dangling/cross-project/closed-with-no-merge
 * blocker sets it, even while the others are still cleanly, reachably pending. With exactly one id this
 * degenerates to precisely the single-blocker logic that existed before this card — same lookups, same
 * order, same returns — so a single-blocker deferral's behavior is unchanged.
 *
 * @decision ca0957d7 — `stuck` also folds in {@link resolveDeferredEventStuck}'s read of
 * `task.deferredUntilEvent` while `deferred` is true — see the full record for why, and for why a
 * blocker-less deferral no longer short-circuits straight to `stuck:false`.
 */
export async function resolveDeferredEffective(
  db: Db, projectId: string,
  task: Pick<Task, "id" | "deferred" | "deferredUntilTaskId" | "deferredStuck" | "deferredUntilEvent">,
  includeMerged: boolean,
): Promise<ResolvedDeferredState> {
  const raw = task.deferred === true;
  const rawStuck = task.deferredStuck === true;
  const ids = Array.isArray(task.deferredUntilTaskId)
    ? task.deferredUntilTaskId
    : task.deferredUntilTaskId ? [task.deferredUntilTaskId] : [];
  const eventStuck = raw ? resolveDeferredEventStuck(db, projectId, task.deferredUntilEvent) : false;
  // Genuine determinations, independent of merged state — deferred:false is NEVER stuck (`eventStuck` is
  // forced false above whenever `!raw`, so it can never leak through here). A blocker-less deferral (no
  // deferredUntilTaskId) is no longer unconditionally "never stuck" (card ca0957d7) — it can still carry a
  // deferredUntilEvent whose request has gone unfireable. Self-heals a stale `deferredStuck` left over
  // from a since-cleared or re-pointed deferral either way.
  if (!raw || ids.length === 0) {
    return { deferred: raw, autoCleared: false, stuck: eventStuck, stuckChanged: eventStuck !== rawStuck };
  }
  // UNMEASURED (blocker merged state), not a determination — see this function's own doc. Preserve the
  // raw persisted blocker-stuck bit, never write over it; `eventStuck` is measured either way (cheap,
  // independent of includeMerged) and ORed on top.
  if (!includeMerged) {
    const stuck = rawStuck || eventStuck;
    return { deferred: true, autoCleared: false, stuck, stuckChanged: stuck !== rawStuck };
  }
  const cols = resolveConfig(db.getProject(projectId)?.config).kanbanColumns;
  const terminalKey = columnKeyForRole(cols, "terminal");
  let allMerged = true;
  let anyStuck = false;
  const mergedBlockers: NonNullable<ResolvedDeferredState["mergedBlockers"]> = [];
  for (const blockerId of ids) {
    const blocker = db.getTask(blockerId);
    if (!blocker || blocker.projectId !== projectId) {
      allMerged = false;
      anyStuck = true; // dangling/cross-project blocker
      continue;
    }
    const { merged, repoKey } = await resolveMergedInfo(db, projectId, blocker, true);
    if (merged) { mergedBlockers.push({ id: blocker.id, merged, repoKey }); continue; } // this ONE blocker is satisfied — keep checking the rest
    allMerged = false;
    if (blocker.columnKey === terminalKey) anyStuck = true; // closed with no proven merge → stuck
  }
  // All named TASK blockers merged: `deferred` auto-clears regardless of `eventStuck` — `deferredUntilEvent`
  // never gates `deferred` (see its own doc), and `stuck` is only ever meaningful while `deferred` is true.
  if (allMerged) return { deferred: false, autoCleared: true, stuck: false, stuckChanged: rawStuck !== false, mergedBlockers };
  const stuck = anyStuck || eventStuck;
  return { deferred: true, autoCleared: false, stuck, stuckChanged: stuck !== rawStuck };
}

/**
 * Card ca0957d7 — resolve whether a `deferredUntilEvent` of kind `"request-answered"` can still ever fire,
 * against the LIVE requests store. Mirrors the `deferredUntilTaskId` blocker's dangling-reference check
 * (not found / cross-project → stuck) plus one case a task blocker doesn't have: `state:"cancelled"` — a
 * Request superseded (`question_ask({supersedes})`) or explicitly cancelled can never transition to
 * `"answered"` again, so the annotated trigger is permanently unfireable.
 *
 * `"pending"` is NOT stuck (still genuinely live). `"answered"`/`"consumed"` are deliberately NOT stuck
 * either (card ca0957d7 DoD-1) — both mean the event already fired; the card is simply awaiting a reader's
 * judgement call on its own `deferredReason`, per {@link DeferredUntilEvent}'s "never auto-clears, this is
 * a pointer" contract. Conflating "already fired" with "can never fire" would turn a working, quiet queue
 * into a wall of false alarms.
 *
 * @decision 59fa6403 — a `type:"notice"` row (`state:"notice"`) is UNFIREABLE, same as `"cancelled"`: it
 * is self-terminal and never transitions to `"answered"`, so a `deferredUntilEvent` naming one can never
 * fire either.
 *
 * `kind:"gate-fail-naming"` always returns `false` — see {@link DeferredUntilEventKind}'s own doc for why
 * that kind has no analogous dangling case to detect.
 */
function resolveDeferredEventStuck(db: Db, projectId: string, event: DeferredUntilEvent | null | undefined): boolean {
  if (!event || event.kind !== "request-answered") return false;
  const q = db.getQuestion(event.key);
  if (!q || q.projectId !== projectId) return true; // dangling / cross-project — can never resolve
  // cancelled/superseded, or a self-terminal notice → unfireable; pending/answered/consumed are fine.
  return q.state === "cancelled" || q.state === "notice";
}

/**
 * Write-through persist for {@link resolveDeferredEffective}'s `autoCleared`/`stuckChanged` transitions —
 * updates the EXISTING `deferred`/`deferredStuck` columns to the derived truth (never a new cached flag
 * beyond the persisted `deferredStuck` column itself), so downstream consumers that read them straight off
 * the DB (the idle watchdog, `db.listTasks`) self-heal on the next read that happens to pass through this
 * MCP layer, without needing any knowledge of `deferredUntilTaskId` themselves. Best-effort / NON-FATAL by
 * design (card 793ac76d review): a board read must never fail because this persist failed — the caller
 * already computed the correct in-memory value from `resolveDeferredEffective` and returns that
 * regardless of whether this write lands. Returns whether it actually landed: card f5292cf9 — a caller
 * that got `false` back for an `autoCleared` attempt must NOT build its response from a plain re-read
 * alone (see {@link rereadAfterPersist}'s own callers) — the row is still the PRE-persist row in that
 * case, so the response would otherwise pair the always-correct computed `deferred:false` with a stale,
 * still-non-null `deferredUntilTaskId`/`deferredReason`/`deferredAt` straight off that row — the exact
 * cf62c1ef contradiction resurrected on the failure path. Overlay `deferredUntilTaskId`/`deferredReason`/
 * `deferredAt` to `null` on top of the re-read when this returns `false` for an `autoCleared` attempt;
 * never needed when it returns `true` (the re-read already reflects the clear) or for a `stuckChanged`-only
 * attempt (that write never touches those three fields either way).
 *
 * On an `autoCleared` transition, also clears `deferredUntilTaskId` to `null` in the SAME transaction —
 * leaving it set was a footgun (see docs/decisions/cf62c1ef-....md): a stale blocker reference would
 * silently re-arm and swallow a future, unrelated manual re-defer. A `stuckChanged`-only write (deferred
 * stays true) leaves `deferredUntilTaskId` untouched — the blocker reference is still exactly what made it
 * stuck.
 * @decision cf62c1ef
 *
 * Card c90e9525: an `autoCleared` transition ALSO nulls `deferredAt`/`deferredReason` in the same write —
 * once `deferred` flips false, a stale reason/date left behind would misdescribe a card that is no longer
 * deferred at all. This is NOT new auto-clear logic for a MANUAL deferral (the card's DoD-1 forbids that);
 * it only extends the ALREADY-EXISTING route-(a) auto-clear (card 93669813, unrelated to this card's own
 * scope) to also clear the two fields it happens to share a write with — a manual deferral is never
 * auto-cleared by anything, so this branch is unreachable for one.
 *
 * Card f5292cf9: the row write and the edge release used to be two independent `db` calls — a throw from
 * the SECOND one (`releaseDeferralEdges`) after the FIRST one (`updateTask`) already landed left the row
 * genuinely half-updated (`deferred:false` persisted, edges still gating). Both now run in ONE
 * `db.runInTransaction` so a failure anywhere in this function leaves the row exactly as it was before the
 * attempt — only "fully landed" or "untouched" are reachable, never a partial state.
 */
function persistDeferredStateBestEffort(
  db: Db, taskId: string, state: Pick<ResolvedDeferredState, "autoCleared" | "stuck" | "stuckChanged" | "mergedBlockers">,
): boolean {
  if (!state.autoCleared && !state.stuckChanged) return true; // nothing to persist — trivially landed
  try {
    db.runInTransaction(() => {
      // Re-fetch immediately before folding, rather than trusting the caller's snapshot: closes the
      // git-log-scan-shaped race window and, as a proven consequence, makes two near-simultaneous
      // autoCleared reads on the same row structurally unable to fold twice. See
      // docs/decisions/1d27c3cd-....md (site 1) for the full argument.
      // @decision 1d27c3cd
      const fresh = db.getTask(taskId);
      if (!fresh) return; // deleted concurrently — nothing left to persist
      const patch: Parameters<Db["updateTask"]>[1] = state.autoCleared
        ? {
            deferred: false, deferredStuck: false, deferredAt: null, deferredReason: null,
            // Card 1d27c3cd: this auto-release IS the designed, recommended way a deferral ends — which is
            // exactly why it must not also be the thing that silently destroys the closure record
            // `deferredReason` held. Fold it into the body before it's lost, same as the manual-clear branch
            // in updateProjectTask below. Only when there's actually a reason to save.
            ...(fresh.deferredReason ? { body: foldReleasedDeferralIntoBody(fresh.body, fresh.deferredReason, new Date().toISOString()) } : {}),
          }
        : { deferredStuck: state.stuck };
      // DELIBERATELY UN-VERSIONED (no baseVersion / optimistic-concurrency check on this body write): the
      // re-fetch above closes the wide git-scan-shaped window, but a residual, much narrower one remains —
      // an unrelated tasks_update({body, baseVersion}) landing in the single synchronous gap between the
      // `db.getTask` read above and this `db.updateTask` write would still lose its edit, since `body` is a
      // full replace and this write never checks version. Accepted, not fixed: this is a best-effort side
      // effect of a plain board READ (this function's own doc: "a board read must never fail... because this
      // persist failed"), so there is no caller-supplied baseVersion to check even in principle — plumbing
      // one through would mean tasks_list/tasks_get themselves start demanding a version just to read the
      // board, which is a contract this card must not change. Every other blind writer in this file
      // (heldByPatch/deferredAtPatch in updateProjectTask) carries the identical residual risk.
      db.updateTask(fresh.id, patch);
      // Card 3df86c87 (cf62c1ef's "no stale blocker reference" guarantee, on the edge storage): the released
      // deferral's edges are RELEASED, not deleted (gates_deferral cleared; kept as `released` history unless the
      // user also declared them) — the card no longer projects a deferredUntilTaskId, and the closure history stays
      // visible as a resolved, display-only entry.
      if (state.autoCleared) {
        db.releaseDeferralEdges(fresh.id);
        // Card 3df86c87: the release fired on a LIVE git merge scan; stamp each blocker's merged ship-state
        // (setTaskMergedInfoNoTouch — the drawer's own cache-fill, never bumping updatedAt) so the released,
        // now-released/declared edge and `ready` agree that the blocker is done. Only fills a blocker with no stamp yet.
        for (const mb of state.mergedBlockers ?? []) {
          const b = db.getTask(mb.id);
          if (b && !b.mergedSha) {
            db.setTaskMergedInfoNoTouch(mb.id, { mergedSha: mb.merged.sha, mergedRepoKey: mb.repoKey, mergedDate: mb.merged.date, mergedVerification: mb.merged.verification ?? null, mergedStampSource: "backfill" });
          }
        }
      }
    });
    return true;
  } catch (e) {
    console.warn(`[mcp/tasks] best-effort deferred/deferredStuck write-through failed for task ${taskId} (read result is unaffected):`, e);
    return false;
  }
}

/**
 * Re-read a task row immediately after a write that may have landed MORE than the caller's own patch
 * described — a server-folded `body` (the released-deferral closure paragraph), the `version` bump that
 * follows from it, a cleared `deferredUntilTaskId`/`deferredUntilEvent` — so the response reflects the
 * ACTUAL post-persist row instead of a manually-overlaid pre-write snapshot that can silently drift from
 * it (card 363f5c2d, M6/M7: the ack used to report the OLD version while the DB was already one ahead).
 * ONE helper, shared by every write/read path that persists a deferral-release side effect:
 * {@link updateProjectTask}'s manual `deferred:false` release, and the auto-release best-effort
 * write-through ({@link persistDeferredStateBestEffort}, read by {@link listProjectTasks}/
 * {@link getProjectTask}) — never per-site patching. Falls back to `fallback` only if the row was deleted
 * concurrently between the write and this read; never throws.
 * @decision 363f5c2d
 */
function rereadAfterPersist(db: Db, taskId: string, fallback: Task): Task {
  return db.getTask(taskId) ?? fallback;
}

/**
 * Card f5292cf9: when {@link persistDeferredStateBestEffort} attempted an `autoCleared` transition and it
 * did NOT land (`landed:false`), the row {@link rereadAfterPersist} hands back is still the PRE-persist
 * row — pairing that straight with the always-correct computed `deferred:false` would echo the cf62c1ef
 * contradiction right back (a non-null `deferredUntilTaskId`/stale `deferredReason`/`deferredAt` alongside
 * `deferred:false`). Overlay the three fields the failed write would have cleared; a no-op whenever
 * `autoCleared` is false (nothing was ever meant to clear) or the write actually landed (the re-read
 * already reflects the clear, and overlaying again would just be redundant).
 */
function overlayFailedAutoClear<T extends Pick<Task, "deferredUntilTaskId" | "deferredReason" | "deferredAt">>(
  row: T, autoCleared: boolean, landed: boolean,
): T {
  if (!autoCleared || landed) return row;
  return { ...row, deferredUntilTaskId: null, deferredReason: null, deferredAt: null };
}

/**
 * `deferredReason` is cleared the moment a deferral ends — both on an explicit manual `deferred:false`
 * and on the designed `deferredUntilTaskId` auto-release path — and that clear is CORRECT. But the REASON
 * itself is a closure record, not disposable state, so it's folded into the card BODY first, as its own
 * paragraph. See docs/decisions/1d27c3cd-....md (site 2).
 * @decision 1d27c3cd
 *
 * IDEMPOTENT across repeated defer/release cycles: strips any PRIOR "Previously deferred" paragraph
 * before appending the new one, so a card that defers and releases many times over its life keeps only
 * the LATEST release's reasoning in its body, never a growing pile of stale ones. `reason`'s BLANK-LINE
 * breaks are collapsed to a single `\n` first, never a space and never `\n\n` — see
 * docs/decisions/595fe28f-....md for a real specimen of what a space does to a structured reason, and why
 * `\n\n` specifically would break this function's idempotence.
 * @decision 595fe28f
 */
export const DEFERRED_RELEASE_NOTE_PREFIX = "**Previously deferred:**";

export function foldReleasedDeferralIntoBody(body: string, reason: string, releasedAt: string): string {
  const safeReason = reason.replace(/\s*\n{2,}\s*/g, "\n").trim();
  const note = `${DEFERRED_RELEASE_NOTE_PREFIX}\n${safeReason}\n_(cleared ${releasedAt})_`;
  const paragraphs = body.split(/\n\n+/).filter((p) => !p.trim().startsWith(DEFERRED_RELEASE_NOTE_PREFIX));
  paragraphs.push(note);
  return paragraphs.join("\n\n").trim();
}

/**
 * Card 14c756df — the ONE shared release computation for a manual `deferred:false` un-defer, used by BOTH
 * the agent-facing `updateProjectTask` below AND the human-only REST route (POST /api/tasks/:id,
 * gateway/server.ts), so the two paths can't diverge on this again (363f5c2d's M6 fix only ever reached
 * the MCP path, which is exactly the asymmetry this card closes).
 *
 * Only ever called when the caller has already confirmed `patch.deferred === false` — that's also the
 * trigger for guards that live OUTSIDE this helper (e.g. c90e9525's manual-deferral-needs-a-reason check),
 * so callers must still gate on it themselves rather than relying on this function to no-op otherwise.
 *
 * Mirrors the MCP path's own `freshForFold` re-fetch: reads the row FRESH, immediately before folding,
 * rather than trusting `owned` (read earlier in the caller, possibly before an `await`) — closes the race
 * where a concurrent write already cleared/changed `deferredReason`/`body` in between.
 *
 * @decision 1d27c3cd
 *
 * Card f5292cf9 (lead gen 384): a forced clear (the caller left `deferredUntilTaskId` untouched in THIS
 * patch) is reported back as `releaseDeferralEdgesAsHistory:true` rather than a `deferredUntilTaskIdPatch:
 * null` value to fold into the generic row patch — the generic `db.updateTask({deferredUntilTaskId:null})`
 * path DELETES the alias edge with no history (`setDeferralEdges`/`applyBlocksPatch`), which is correct
 * for an EXPLICIT caller clear but was also, until this card, what a forced/implicit clear went through —
 * an asymmetry against the auto-release path (`persistDeferredStateBestEffort`), which has always called
 * `releaseDeferralEdges` to keep the edge as `released` history instead. The caller must call
 * `db.releaseDeferralEdges(ownedId)` itself (inside the same write transaction, only once the write it
 * guards is confirmed to actually land) when this flag comes back true, and must NOT also fold
 * `deferredUntilTaskId` into the row patch in that case. An EXPLICIT same-patch value (the field is NOT
 * left untouched) never reaches this function's own branch at all — that case is unaffected and keeps
 * deleting, matching `setDeferralEdges`'s own documented "explicit clear — no history" contract.
 */
export function computeDeferralReleasePatch(
  db: Db,
  ownedId: string,
  owned: Pick<Task, "deferredReason" | "body">,
  patch: { deferredUntilTaskId?: string | string[] | null; deferredUntilEvent?: DeferredUntilEvent | null; body?: string },
): {
  deferredReasonPatch: null;
  releaseDeferralEdgesAsHistory?: true;
  deferredUntilEventPatch?: null;
  bodyFoldPatch?: string;
} {
  const result: ReturnType<typeof computeDeferralReleasePatch> = { deferredReasonPatch: null };
  if (patch.deferredUntilTaskId === undefined) result.releaseDeferralEdgesAsHistory = true;
  if (patch.deferredUntilEvent === undefined) result.deferredUntilEventPatch = null;
  const freshForFold = db.getTask(ownedId) ?? owned;
  if (freshForFold.deferredReason) {
    result.bodyFoldPatch = foldReleasedDeferralIntoBody(patch.body ?? freshForFold.body, freshForFold.deferredReason, new Date().toISOString());
  }
  return result;
}

/**
 * Backstop cap on a DEFAULT board read so a big board can't overflow the tool-result token cap with no
 * explicit limit — the EXACT sibling of DEFAULT_AGENT_SUMMARY_CAP (agentView) / DEFAULT_SESSION_SUMMARY_CAP
 * (sessionView). The CALLER applies it as the default `limit` (see server.ts tasks_list + platform
 * list_all_tasks), so an `includeBody:true` read on a board with hundreds of cards is bounded by row count
 * rather than dumping every body. Callers page past it with an explicit limit/offset.
 */
export const DEFAULT_TASK_SUMMARY_CAP = 100;

/** Filters + projection for {@link listProjectTasks}. */
export interface ListTasksOptions {
  /** Return only tasks in these column keys; omit/empty = all columns. */
  columns?: string[];
  /** Drop terminal cards — the column with the `terminal` role (last-column fallback). Default true. */
  excludeDone?: boolean;
  /** Return full Task rows (with body) instead of lightweight summaries. Default false. */
  includeBody?: boolean;
  /**
   * Return only tasks at or above this priority level (lower number = higher priority): e.g.
   * minPriority:'p1' keeps p0 + p1 and drops p2 + p3. Omit = all priorities.
   */
  minPriority?: TaskPriority;
  /**
   * Return only tasks whose id STARTS WITH this prefix — a scoped read the caller reaches for INSTEAD
   * of paging a huge offset/limit window when they already know (part of) the id (card dc647ae2). A
   * plain filter, not a resolve: no match is just an empty list, never an "ambiguous"/"not found" error.
   */
  idPrefix?: string;
  /** Return only tasks whose title contains this (case-insensitive) substring — the name-based sibling of `idPrefix`. */
  titleContains?: string;
  /** Card 3df86c87 — return only the direct children of this parent (full id or an id-prefix). */
  parentId?: string;
  /** Card 3df86c87 — return only READY work: workReady-lane cards, not held, not deferred, no open `blocks` edge. */
  ready?: boolean;
  /** Skip the first N rows (after filtering, before limit) — bounded-read pagination. Omit = 0. */
  offset?: number;
  /** Return at most N rows (after offset) — bounded-read pagination. Omit = no slice (caller caps). */
  limit?: number;
  /**
   * Compute the git-derived `merged` enrichment per row. Default true (preserves tasks_list /
   * list_all_tasks behavior). Pass false to skip the enrichment ENTIRELY (no `readHeadSha`, no
   * cached-map lookup, no scan) for a caller — e.g. the companion board — that never surfaces
   * `merged` and would otherwise pay for a field it discards (card f6753002).
   */
  includeMerged?: boolean;
}

/**
 * Project each row down to ONLY the given top-level key names (card 23fde5f8) — the `fields:[...]`
 * param on `tasks_list`. Returns `rows` UNCHANGED when `fields` is omitted/empty (today's behavior,
 * byte-identical) so this is a pure opt-in, never a silent shape change for an existing caller. An
 * unmatched/unknown field name is silently absent from the projected row, never an error — the same
 * tolerant convention `columns`/`titleContains` already use elsewhere in this file; a caller who typos
 * a field name gets a smaller row, not a thrown error. Deliberately does NOT force `id` into the
 * projection — if the caller omits it, it's omitted, since a silent "we know better" addition would
 * make the response NOT actually match what was asked for (the exact defect this projection exists to
 * fix on the write side, per the card: "un-asked-for fields absent from the response").
 */
export function pickFields<T extends Record<string, unknown>>(rows: T[], fields?: string[]): Partial<T>[] | T[] {
  if (!fields || fields.length === 0) return rows;
  const want = new Set(fields);
  return rows.map((row) => {
    const out: Partial<T> = {};
    for (const key of want) {
      if (key in row) out[key as keyof T] = row[key as keyof T];
    }
    return out;
  });
}

/** Project ONE (already merged-enriched) Task row down to its summary (drops the unbounded body). Mirrors toAgentSummary. */
export const toTaskSummary = (t: TaskWithMerged): TaskSummary => ({
  id: t.id, title: t.title, columnKey: t.columnKey, position: t.position, priority: t.priority, updatedAt: t.updatedAt, merged: t.merged, repoKey: t.repoKey ?? null,
  deferred: t.deferred === true, deferredUntilTaskId: t.deferredUntilTaskId ?? null, deferredStuck: t.deferredStuck === true,
  deferredAt: t.deferredAt ?? null, deferredReason: t.deferredReason ?? null,
  held: t.held === true, heldBy: t.heldBy ?? null, parentId: t.parentId ?? null,
});

/**
 * Project a project's tasks to the board LIST shape the REST board route returns (card 4fa2c146 — the
 * 2026-07-16 perf profile found that route shipping every DONE card's full markdown body every 4s poll:
 * 2.79MB / 1263 tasks, 1230 of them done). Mirrors the tasks_list summary-vs-full split, but at column
 * granularity instead of an all-or-nothing switch: a LIVE (non-terminal-column) task keeps its full
 * `body` — the common card-open/edit path pays no extra round trip — while a DONE task's body is dropped
 * to a `hasBody` flag; its drawer lazy-fetches the body on open via GET /api/tasks/:id. `terminalKey` is
 * the resolved terminal column key (`columnKeyForRole(cols, "terminal")`), or undefined on a board with
 * no terminal role assigned — nothing is ever dropped in that case, matching listProjectTasks's fallback.
 */
export function toBoardTasks(
  tasks: Task[], terminalKey: string | undefined,
  /** Card 3df86c87 — per-task relation roll-up from {@link boardRollup}; omitted ⇒ zeros (callers with no db at hand). */
  rollup?: ReturnType<typeof boardRollup>,
): BoardTask[] {
  return tasks.map((t) => {
    const hasBody = !!t.body?.trim();
    const r = rollup?.get(t.id) ?? { childCount: 0, childDone: 0, blockedByOpen: 0, blockedByFirst: null };
    if (terminalKey && t.columnKey === terminalKey) {
      const { body: _body, ...rest } = t;
      return { ...rest, hasBody, ...r };
    }
    return { ...t, hasBody, ...r };
  });
}

/**
 * List a project's board tasks, filtered + projected. DEFAULTS to a lightweight SUMMARY (no body)
 * with terminal cards excluded — a bounded board read that doesn't grow without limit as cards pile
 * up in the terminal lane. The terminal column is DERIVED from the resolved config by its `terminal`
 * ROLE (with last-column fallback for legacy boards), never hardcoded. Pass includeBody:true for full
 * bodies (or use {@link getProjectTask}).
 *
 * Bounded-read pagination (offset/limit) is applied AFTER all filtering and BEFORE projection — the pure
 * slicing sibling of projectAgentList/projectSessionList (no internal default cap; the caller computes the
 * effective limit from {@link DEFAULT_TASK_SUMMARY_CAP}). Slicing before projection keeps the body off the
 * dropped rows, and (when this call is given an offset/limit) bounds the merged-state enrichment below
 * to whatever rows this call actually returns.
 *
 * Every row (summary or full) also carries `merged` — the task's git-derived ship state, or `null` if
 * not proven merged; see {@link getTaskMergedInfo}'s fail-safe contract.
 *
 * @decision 9983eed6
 */
/**
 * Resolve a `parentId` filter argument (full id or an unambiguous {@link MIN_ID_PREFIX_LEN}-char prefix)
 * against this project's own tasks via the SAME {@link resolveIdPrefix} resolver `tasks_get`/
 * `worker_spawn`'s own id-prefix args use — card d56c6ef0, replacing a raw `startsWith` that had no
 * length floor and no ambiguity check (so a short prefix shared by two different parents silently
 * pooled BOTH parents' children into one result). An ambiguous prefix returns `{error}` naming every
 * candidate, mirroring {@link resolveProjectTaskId}, never a silent pick. A prefix that resolves to
 * NOTHING (too short, or no match) is not itself an error — it's reported as `{ parentId: null }`, the
 * same "no match ⇒ empty filter" convention `idPrefix` already documents; {@link filterProjectTasks}
 * below turns that into zero matching children rather than throwing.
 */
export function resolveParentIdFilter(db: Db, projectId: string, parentId: string): { parentId: string | null } | { error: string } {
  const r = resolveIdPrefix(db.listTasks(projectId), parentId);
  if (r.kind === "found") return { parentId: r.record.id };
  if (r.kind === "ambiguous") {
    return { error: `ambiguous parent id-prefix '${parentId}' — it matches ${r.ids.join(", ")}; pass more characters or the full id` };
  }
  return { parentId: null };
}

/**
 * The FILTER core shared by {@link listProjectTasks} and {@link countProjectTasks} — applies every
 * column/priority/id/title filter but no pagination, projection, or merged-state enrichment.
 * @decision 9798200c
 */
function filterProjectTasks(
  db: Db, projectId: string,
  opts: Pick<ListTasksOptions, "columns" | "excludeDone" | "minPriority" | "idPrefix" | "titleContains" | "parentId">,
): Task[] {
  const { columns, excludeDone = true, minPriority, idPrefix, titleContains, parentId } = opts;
  let tasks = db.listTasks(projectId);
  if (excludeDone) {
    const cols = resolveConfig(db.getProject(projectId)?.config).kanbanColumns;
    const terminalKey = columnKeyForRole(cols, "terminal");
    if (terminalKey) tasks = tasks.filter((t) => t.columnKey !== terminalKey);
  }
  if (columns && columns.length) {
    const want = new Set(columns);
    tasks = tasks.filter((t) => want.has(t.columnKey));
  }
  if (minPriority) {
    // Lower priority string sorts lower (p0 < p1 < …), and lower = higher priority, so "at or above
    // minPriority" is a simple string <= comparison.
    tasks = tasks.filter((t) => t.priority <= minPriority);
  }
  if (idPrefix) tasks = tasks.filter((t) => t.id.startsWith(idPrefix));
  if (parentId) {
    // card d56c6ef0: resolve to the parent's FULL id first (see resolveParentIdFilter above) and filter
    // by EXACT equality — never a raw startsWith on the stored parentId, which could silently pool the
    // children of two different parents sharing a short prefix. An ambiguous `parentId` is reported to
    // the caller separately (the tasks_list tool handler checks it before ever reaching this filter);
    // here it degrades to "no match" rather than erroring, same as a too-short/no-match prefix.
    const resolved = resolveParentIdFilter(db, projectId, parentId);
    const resolvedParentId = "error" in resolved ? null : resolved.parentId;
    tasks = resolvedParentId ? tasks.filter((t) => t.parentId === resolvedParentId) : [];
  }
  if (titleContains) {
    const needle = titleContains.toLowerCase();
    tasks = tasks.filter((t) => t.title.toLowerCase().includes(needle));
  }
  return tasks;
}

/**
 * Card 3df86c87 — the `ready` filter: cards in the project's `workReady`-role column that are not held,
 * not (effectively) deferred, and have NO open incoming `blocks` edge. `deferred` is the READ-RESOLVED
 * value (a deferral whose blockers all merged reads false), and a deferred card is never ready whether or
 * not it carries gates_deferral edges. Applied BEFORE pagination.
 */
async function filterReadyTasks(db: Db, projectId: string, tasks: Task[]): Promise<Task[]> {
  const cols = resolveConfig(db.getProject(projectId)?.config).kanbanColumns;
  const workReadyKey = columnKeyForRole(cols, "workReady");
  if (!workReadyKey) return [];
  const open = openBlockersByTask(db.listTasks(projectId), db.listRelations(projectId), columnKeyForRole(cols, "terminal"));
  const out: Task[] = [];
  for (const t of tasks) {
    if (t.columnKey !== workReadyKey || t.held === true || (open.get(t.id)?.count ?? 0) > 0) continue;
    const { deferred } = await resolveDeferredEffective(db, projectId, t, true);
    if (!deferred) out.push(t);
  }
  return out;
}

export async function listProjectTasks(
  db: Db, projectId: string, opts: ListTasksOptions = {},
): Promise<TaskWithMerged[] | TaskSummary[]> {
  const { includeBody = false, offset, limit, includeMerged = true } = opts;
  let tasks = filterProjectTasks(db, projectId, opts);
  if (opts.ready) tasks = await filterReadyTasks(db, projectId, tasks);
  if (offset !== undefined) tasks = tasks.slice(offset);
  if (limit !== undefined) tasks = tasks.slice(0, limit);
  // Merged-state enrichment (card 9983eed6): one cached, bounded git-log scan per repo backs every
  // task's O(1) map lookup here — see getTaskMergedInfo — so this stays cheap regardless of board size.
  // Skipped entirely when includeMerged is false (card f6753002).
  // Deferred auto-clear (card 793ac76d): rides the SAME per-row pass — see resolveDeferredEffective's
  // own doc for why the write-through only fires on a genuine transition.
  const withMerged: TaskWithMerged[] = await Promise.all(
    tasks.map(async (t) => {
      const merged = (await resolveMergedInfo(db, projectId, t, includeMerged)).merged;
      const { deferred, autoCleared, stuck, stuckChanged, mergedBlockers } = await resolveDeferredEffective(db, projectId, t, includeMerged);
      // Card 363f5c2d (M7): a persist here can fold `deferredReason` into `body` and bump `version` — the
      // SAME transition `persistDeferredStateBestEffort` itself gates on (autoCleared || stuckChanged), so
      // re-read the row post-persist via rereadAfterPersist rather than echoing the pre-persist `t` the
      // caller never actually sees landed (stale body/deferredAt/deferredReason/version/deferredUntilTaskId).
      // Skipped when nothing was persisted — `t` is already accurate then, so there's nothing to re-read.
      const persisted = autoCleared || stuckChanged;
      const landed = persisted ? persistDeferredStateBestEffort(db, t.id, { autoCleared, stuck, stuckChanged, mergedBlockers }) : true;
      // Card f5292cf9: overlay the would-have-cleared fields when an autoCleared persist attempt didn't
      // land — see overlayFailedAutoClear's own doc for why a plain re-read alone isn't enough there.
      const base = overlayFailedAutoClear(persisted ? rereadAfterPersist(db, t.id, t) : t, autoCleared, landed);
      // Card 634edd2b: `mergedVerification` destructured OUT of the spread and re-exposed as
      // `mergedVerificationAtMerge` — see TaskWithMerged's own doc for why the raw name is ambiguous
      // against the live `merged.verification` sitting right next to it.
      // Card 494332aa: `mergedStampSource` is stripped too and gates the value — a read-time (backfilled) tier is never "at merge".
      const { mergedVerification, mergedStampSource, ...rest } = base;
      return { ...rest, deferred, deferredStuck: stuck, merged, mergedVerificationAtMerge: atMergeVerification(mergedVerification, mergedStampSource) };
    }),
  );
  return includeBody ? withMerged : withMerged.map(toTaskSummary);
}

/**
 * {@link countProjectTasks} that ALSO honours `ready:true` (card 3df86c87): the ready predicate needs the
 * read-resolved `deferred` state (async, git-derived), which the sync counter cannot compute, so a ready count
 * goes through {@link filterReadyTasks} first and tallies what survives. Without `ready` this is exactly
 * countProjectTasks (same sync path, no extra cost).
 */
export async function countProjectTasksAsync(
  db: Db, projectId: string,
  opts: Pick<ListTasksOptions, "columns" | "excludeDone" | "minPriority" | "idPrefix" | "titleContains" | "parentId" | "ready"> = {},
): Promise<TaskCounts> {
  if (!opts.ready) return countProjectTasks(db, projectId, opts);
  const tasks = await filterReadyTasks(db, projectId, filterProjectTasks(db, projectId, opts));
  const byColumn: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  for (const t of tasks) {
    byColumn[t.columnKey] = (byColumn[t.columnKey] ?? 0) + 1;
    byPriority[t.priority] = (byPriority[t.priority] ?? 0) + 1;
  }
  return { total: tasks.length, byColumn, byPriority };
}

/** Per-column and per-priority totals — {@link countProjectTasks}'s return shape. */
export interface TaskCounts {
  total: number;
  byColumn: Record<string, number>;
  byPriority: Record<string, number>;
}

/**
 * Count a project's board tasks by column and priority WITHOUT fetching row bodies or paying for the
 * per-task merged-state git enrichment (card 9798200c) — the common "how many cards, by column/priority"
 * question, answered in a few hundred bytes instead of the full filtered row set. Applies the SAME
 * column/priority/id/title filters as {@link listProjectTasks} (offset/limit/includeBody/includeMerged
 * don't apply to a count and are simply absent from the accepted options).
 */
export function countProjectTasks(
  db: Db, projectId: string,
  opts: Pick<ListTasksOptions, "columns" | "excludeDone" | "minPriority" | "idPrefix" | "titleContains" | "parentId"> = {},
): TaskCounts {
  const tasks = filterProjectTasks(db, projectId, opts);
  const byColumn: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  for (const t of tasks) {
    byColumn[t.columnKey] = (byColumn[t.columnKey] ?? 0) + 1;
    byPriority[t.priority] = (byPriority[t.priority] ?? 0) + 1;
  }
  return { total: tasks.length, byColumn, byPriority };
}

/**
 * card 342e433d: resolve `taskId` against this project's OWN tasks as EITHER a full id OR an
 * unambiguous id-PREFIX (mirrors id-prefix.ts › getByIdPrefix, generalized to tasks — the
 * candidate list is `db.listTasks(projectId)`, so prefix-scanning IS the ownership check: a
 * cross-project id can never appear in the candidate set). An ambiguous prefix names BOTH
 * candidate ids rather than silently picking one; kept HERE so getProjectTask/updateProjectTask
 * (and their platform cross-project callers) resolve identically.
 */
function resolveProjectTaskId(db: Db, projectId: string, taskId: string): Task | { error: string } {
  const r = resolveIdPrefix(db.listTasks(projectId), taskId);
  if (r.kind === "found") return r.record;
  if (r.kind === "ambiguous") {
    return { error: `ambiguous task id-prefix '${taskId}' — it matches ${r.ids.join(", ")}; pass more characters or the full id` };
  }
  // Not on THIS project's board. Distinguish "no such id anywhere" from "exists on another project's
  // board" (card dc647ae2 part B) — the latter is a SCOPE error (a worker handed an out-of-scope id),
  // not a missing card, and the two should never read the same to a caller trying to tell them apart.
  const elsewhere = resolveIdPrefix(
    db.listAllProjects().filter((p) => p.id !== projectId).flatMap((p) => db.listTasks(p.id)),
    taskId,
  );
  if (elsewhere.kind !== "none") {
    return { error: `task '${taskId}' not found in this project — it exists on another project's board (out of scope for this session)` };
  }
  return { error: "task not found in this project" };
}

/**
 * The connected-requests summary {@link getProjectTask}/tasks_get attaches to a task (card 988bb585) —
 * lets an agent working a card see AT A GLANCE whether it has prior owner Requests (pending or already
 * answered) it should read via task_requests_list/task_request_get before proceeding, instead of missing
 * them entirely (the root problem: the read side used to ignore `task_id` altogether). `answered` counts
 * BOTH 'answered' and 'consumed' rows — both already carry the human's answer; 'consumed' only means the
 * ASKING agent already drained it via question_pull, not that the answer is unavailable here. `cancelled`
 * (question_cancel/dismiss, card feat(orchestration): question_cancel + dismiss) is counted SEPARATELY —
 * a cancelled request was NEVER answered, so it must never be folded into `answered` (nor derived as
 * `total - pending`, which would silently do exactly that once a fourth state exists). `notices` (card
 * 59fa6403 round 2, b13df292) is a FIFTH bucket, likewise counted SEPARATELY — a `type:"notice"` row is
 * self-terminal and was never answered either, so it must never be folded into `answered` (the original
 * defect this card's CR caught). `total` still counts every row regardless of state;
 * `pending + answered + cancelled + notices === total`.
 */
export interface TaskRequestsSummary {
  total: number;
  answered: number;
  pending: number;
  cancelled: number;
  notices: number;
  items: Array<{ id: string; type: QuestionType; title: string; state: QuestionState }>;
}

/** A task extended with its connected-requests summary + git-derived merged state — what getProjectTask/tasks_get returns. */
/**
 * Gate provenance of a card's landing, read from its durable `merge_done` event (never git). `gateRan:null` =
 * the landing predates the stamp (unknown, NOT "no gate"). `gateOpId` is the op whose verdict covered the
 * landing (read it via `gate_status`/`gate_history`; a reused self-check's op when `skipReason` is
 * `"reused-self-check"`); `gatedTip` is the head that gate ran on. An ungated landing is never a pass.
 */
export interface MergeGateProvenance {
  gateRan: boolean | null;
  skipReason: string | null;
  gateOpId: string | null;
  gatedTip: string | null;
  overrideReason?: string;
  redSelfCheckOpId?: string;
}

/** The newest real landing's {@link MergeGateProvenance} for `task`, or `null` when no `merge_done` was filed for it. */
export function resolveMergeGateProvenance(db: Db, task: Task): MergeGateProvenance | null {
  const done = db.listEventsForTaskKind(task.id, "merge_done").filter((e) => e.detail?.reconciled !== true);
  if (done.length === 0) return null;
  // Prefer the landing whose recorded sha is the one the card now shows (a re-tasked card has several).
  const sha = task.mergedSha ?? null;
  const matching = sha ? done.filter((e) => typeof e.detail?.mergedSha === "string" && (e.detail.mergedSha as string).startsWith(sha)) : [];
  const d = (matching.length > 0 ? matching : done)[(matching.length > 0 ? matching : done).length - 1]!.detail ?? {};
  const gp = d.gateProvenance as { gateRan?: unknown; gateOpId?: unknown; gatedTip?: unknown; skipReason?: unknown } | undefined;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const extras = {
    ...(typeof d.overrideReason === "string" ? { overrideReason: d.overrideReason } : {}),
    ...(typeof d.redSelfCheckOpId === "string" ? { redSelfCheckOpId: d.redSelfCheckOpId } : {}),
  };
  if (gp && typeof gp.gateRan === "boolean") {
    return { gateRan: gp.gateRan, skipReason: str(gp.skipReason) ?? str(d.skipReason), gateOpId: str(gp.gateOpId), gatedTip: str(gp.gatedTip), ...extras };
  }
  // Pre-stamp landing: only what the older event already said.
  if (d.gateSkipped === "already-landed") return { gateRan: false, skipReason: "already-landed", gateOpId: null, gatedTip: null, ...extras };
  if (typeof d.skipReason === "string") return { gateRan: false, skipReason: d.skipReason, gateOpId: null, gatedTip: null, ...extras };
  return { gateRan: null, skipReason: null, gateOpId: null, gatedTip: null, ...extras };
}

export type TaskWithRequests = TaskWithMerged & TaskRelationView & { mergeGate: MergeGateProvenance | null; requests: TaskRequestsSummary; incomingDeferredItems: IncomingDeferredItemsSummary; heldRequestState: HeldRequestState | null; policy?: ReturnType<typeof policyView> };

/**
 * Card 9623e943 — the READ-ONLY card-policy verdict for `tasks_get` (agents may read, never write). Present ONLY
 * when a stored policy matches the card (a project with no policies returns a byte-identical response). Evaluated
 * for the spawn phase with the shared DB-only evidence readers; merge-phase requirements show as `deferred`.
 * Exported (card 61d32daf) so the board's human REST reads (`GET /api/tasks/:id/policy`, the project-wide
 * `card-policy-status`) render the SAME view rather than a second evaluation.
 */
export async function taskPolicyView(db: Db, projectId: string, task: Pick<Task, "id" | "title">): Promise<ReturnType<typeof policyView> | undefined> {
  const raw = (db.getProject(projectId)?.config as { orchestration?: { cardPolicies?: unknown } } | undefined)?.orchestration?.cardPolicies;
  const never = (): never => { throw new Error("merge-phase evidence is not read by tasks_get"); };
  const ev = await evaluateCardPolicies({ rawPolicies: raw, task, phase: "spawn", evidence: { ...dbPolicyEvidence(db, projectId), codeReview: never, checkpoint: never }, stickyPolicyIds: raw === undefined || (Array.isArray(raw) && raw.length === 0) ? undefined : new Set(db.listCardPolicyMatches(task.id, projectId)) });
  return ev.verdicts.length > 0 ? policyView(ev) : undefined;
}

/**
 * The live-resolved state of a task's {@link Task.heldRequestId} link (card 0ad1ca68) — `null` when the
 * task carries no link at all (the common case). When it DOES carry one, this is ALWAYS resolved fresh
 * from the requests store at read time, never cached on the task row itself — that's what makes the hold
 * "still mechanically visible" after its request is answered/consumed: `state` simply reports whatever
 * the request's CURRENT state is, same categories `Question.state` already uses. `notFound:true` is the
 * fail-visible degrade for a dangling reference (the linked request was since deleted) — mirrors
 * `deferredUntilTaskId`'s own "never silently drop a dangling reference" posture; the caller still sees
 * the id it can no longer resolve, rather than the field silently vanishing.
 */
export type HeldRequestState =
  | { id: string; notFound: true }
  | { id: string; notFound: false; state: QuestionState; title: string; answeredAt: string | null; consumedAt: string | null };

/** Resolve a task's {@link Task.heldRequestId} to its LIVE current state (see {@link HeldRequestState}'s own doc for why this is never cached). `null` when the task carries no link. */
function resolveHeldRequestState(db: Db, task: Pick<Task, "heldRequestId">): HeldRequestState | null {
  if (!task.heldRequestId) return null;
  const q = db.getQuestion(task.heldRequestId);
  if (!q) return { id: task.heldRequestId, notFound: true };
  return { id: q.id, notFound: false, state: q.state, title: q.title, answeredAt: q.answeredAt, consumedAt: q.consumedAt };
}

function summarizeTaskRequests(questions: Question[]): TaskRequestsSummary {
  // Each bucket is derived EXPLICITLY by state — never `total - pending` (that silently mis-groups any
  // state besides pending/answered/consumed, which is exactly the bug a cancelled row exposed here, and
  // exactly the bug a `type:"notice"` row exposed again — see TaskRequestsSummary's own doc).
  let pending = 0, answered = 0, cancelled = 0, notices = 0;
  for (const q of questions) {
    if (q.state === "pending") pending++;
    else if (q.state === "answered" || q.state === "consumed") answered++;
    else if (q.state === "cancelled") cancelled++;
    else if (q.state === "notice") notices++;
  }
  return {
    total: questions.length,
    pending, answered, cancelled, notices,
    items: questions.map((q) => ({ id: q.id, type: q.type, title: q.title, state: q.state })),
  };
}

/**
 * ONE hand-off {@link getProjectTask}'s `incomingDeferredItems` surfaces on the RECEIVING task (card
 * 0d4bc3f0) — the same entry a donor task stores in its own `deferredItems`, re-presented from the other
 * end plus which task it came from, so the recipient never has to already know the donor's id.
 */
export interface IncomingDeferredItem {
  itemId: string;
  text: string;
  status: DeferredItemStatus;
  fromTaskId: string;
  fromTaskTitle: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * {@link getProjectTask}/tasks_get's INBOUND deferred-items summary (card 0d4bc3f0) — mirrors
 * {@link TaskRequestsSummary}'s shape/placement exactly: every {@link DeferredItem} ANY task on this
 * board has recorded with `toTaskId` naming THIS one, regardless of that donor task's own state (open,
 * in progress, or already closed) — a donor that closed without ever getting an "acknowledged"/"declined"
 * answer is exactly the drop this mechanism exists to make visible, so a closed donor is never filtered
 * out here. `open` is the count that matters for detectability (DoD-4): a card reading its OWN
 * `tasks_get` sees, structurally, every hand-off nobody has yet said anything about — no need to go
 * re-read a donor card's prose to notice one was never answered.
 */
export interface IncomingDeferredItemsSummary {
  total: number;
  open: number;
  acknowledged: number;
  declined: number;
  items: IncomingDeferredItem[];
}

/**
 * Computed by scanning THIS project's OTHER tasks for a `deferredItems` entry whose `toTaskId` names
 * `taskId` (card 0d4bc3f0) — there is no separate table to index by `toTaskId` the way `questions.task_id`
 * backs {@link summarizeTaskRequests}; `deferredItems` lives ON the donor task by design (see
 * `Task.deferredItems`'s own doc for why), so the inbound view is necessarily a project-wide scan rather
 * than a targeted lookup. `db.listTasks(projectId)` is already the same per-project read
 * `resolveProjectTaskId` performs for id-prefix resolution, so this costs one more in-memory pass over an
 * already-fetched row set, not an extra DB round trip.
 */
function summarizeIncomingDeferredItems(db: Db, projectId: string, taskId: string): IncomingDeferredItemsSummary {
  let open = 0, acknowledged = 0, declined = 0;
  const items: IncomingDeferredItem[] = [];
  for (const t of db.listTasks(projectId)) {
    if (t.id === taskId || !t.deferredItems?.length) continue;
    for (const it of t.deferredItems) {
      if (it.toTaskId !== taskId) continue;
      if (it.status === "open") open++;
      else if (it.status === "acknowledged") acknowledged++;
      else declined++;
      items.push({ itemId: it.id, text: it.text, status: it.status, fromTaskId: t.id, fromTaskTitle: t.title, createdAt: it.createdAt, updatedAt: it.updatedAt });
    }
  }
  return { total: items.length, open, acknowledged, declined, items };
}

/**
 * Defer a sub-item from `fromTaskId` onto ANOTHER task on the same board (card 0d4bc3f0) — the structured
 * hand-off `tasks_defer_item` writes, alongside (never instead of) a `Related:`/prose note in the body.
 * `toTaskId` accepts the full id or an unambiguous 8-char prefix (mirrors `deferredUntilTaskId`), resolved
 * to the full id before it's written so a later read never has to re-resolve a stale prefix. Rejects a
 * self-reference (a card can't defer an item onto itself) and an id that doesn't resolve on this board —
 * whole call rejected, nothing written, same convention as every other cross-task reference this surface
 * validates (`deferredUntilTaskId`, `supersedes`/`relatedTo`).
 */
export function deferTaskItem(
  db: Db, projectId: string, fromTaskId: string, input: { text: string; toTaskId: string },
): DeferredItem | { error: string } {
  const from = resolveProjectTaskId(db, projectId, fromTaskId);
  if ("error" in from) return from;
  const to = resolveProjectTaskId(db, projectId, input.toTaskId);
  if ("error" in to) return { error: `toTaskId ${to.error}` };
  if (to.id === from.id) return { error: "toTaskId cannot reference the task itself" };
  const text = input.text.trim();
  if (!text) return { error: "text is required" };
  const item = db.appendDeferredItem(from.id, { text, toTaskId: to.id });
  if (!item) return { error: "task not found (deleted concurrently)" };
  return item;
}

/**
 * Flip a deferred item's status (card 0d4bc3f0) — the acknowledge/decline/reopen write, addressed by the
 * OWNING task's id (the donor that recorded it via `tasks_defer_item`) plus the item's own `id` (from that
 * donor's own `tasks_get`, or from the RECEIVING task's `incomingDeferredItems.items[].itemId` +
 * `fromTaskId` — either party can call this; nothing here checks WHICH task the caller currently holds).
 * `taskId` accepts the full id or an unambiguous 8-char prefix.
 */
export function updateDeferredItemStatus(
  db: Db, projectId: string, taskId: string, itemId: string, status: DeferredItemStatus,
): DeferredItem | { error: string } {
  const owned = resolveProjectTaskId(db, projectId, taskId);
  if ("error" in owned) return owned;
  const result = db.setDeferredItemStatus(owned.id, itemId, status);
  if (!result) return { error: "task not found (deleted concurrently)" };
  return result;
}

/**
 * Read ONE full task (title + body) by id, project-scoped: a cross-project id resolves to
 * not-found (same server-side guard posture as updateProjectTask). `taskId` accepts the full id
 * OR an unambiguous 8-char id-prefix (mirrors project_get / worker_spawn's agentId). Includes the
 * task's connected-requests summary (card 988bb585) — every Request whose `task_id` matches this task
 * AND whose own `project_id` matches THIS project (CR follow-up: `question_ask`'s `taskId` is
 * agent-supplied and unvalidated against the asking session's project, so a foreign-project question
 * that happens to carry this project's task id must never surface here — see `db.listQuestionsForTask`).
 * Also includes `merged` (card 9983eed6) — the task's git-derived ship state on this project's repo, or
 * `null` if not proven merged; see {@link getTaskMergedInfo}'s fail-safe contract. Pass
 * `includeMerged:false` (default true) to skip that git lookup entirely for a caller that never
 * surfaces `merged` — e.g. the companion board (card f6753002).
 */
export async function getProjectTask(
  db: Db, projectId: string, taskId: string, opts: { includeMerged?: boolean } = {},
): Promise<TaskWithRequests | { error: string }> {
  const found = resolveProjectTaskId(db, projectId, taskId);
  if ("error" in found) return found;
  const includeMerged = opts.includeMerged ?? true;
  const merged = (await resolveMergedInfo(db, projectId, found, includeMerged)).merged;
  // Deferred auto-clear + stuck-visibility (card 793ac76d / 93669813) — see resolveDeferredEffective's own doc.
  const { deferred, autoCleared, stuck, stuckChanged, mergedBlockers } = await resolveDeferredEffective(db, projectId, found, includeMerged);
  // Card 363f5c2d (M7): re-read post-persist — see listProjectTasks's own comment for why (a persist here
  // can fold deferredReason into body and bump version; echoing pre-persist `found` would report those
  // stale). Skipped when nothing was actually persisted.
  const persisted = autoCleared || stuckChanged;
  const landed = persisted ? persistDeferredStateBestEffort(db, found.id, { autoCleared, stuck, stuckChanged, mergedBlockers }) : true;
  // Card f5292cf9: overlay the would-have-cleared fields when an autoCleared persist attempt didn't land
  // — see overlayFailedAutoClear's own doc for why a plain re-read alone isn't enough there.
  const base = overlayFailedAutoClear(persisted ? rereadAfterPersist(db, found.id, found) : found, autoCleared, landed);
  // Card 634edd2b: same rename as listProjectTasks — see TaskWithMerged's own doc.
  const { mergedVerification, mergedStampSource, ...foundRest } = base;
  return {
    ...foundRest, deferred, deferredStuck: stuck, merged,
    mergedVerificationAtMerge: atMergeVerification(mergedVerification, mergedStampSource),
    mergeGate: merged ? resolveMergeGateProvenance(db, found) : null,
    ...buildRelationView(db, found), // card 3df86c87: parentId/parent/children/relations
    requests: summarizeTaskRequests(db.listQuestionsForTask(projectId, found.id)),
    incomingDeferredItems: summarizeIncomingDeferredItems(db, projectId, found.id),
    heldRequestState: resolveHeldRequestState(db, found),
    ...await (async () => { const policy = await taskPolicyView(db, projectId, found); return policy ? { policy } : {}; })(),
  };
}

/**
 * Wraps a single full task read (`getProjectTask` / `project_task_get`'s single-id path) with the same
 * Loom-controlled spill treatment `tasks_list`/`task_requests_list` already get — never the HOST ENGINE's
 * own opaque overflow-spill, which mangles embedded newlines. See docs/decisions/7aeea78b-....md.
 * @decision 7aeea78b
 *
 * BELOW the cap: returns `task` untouched — byte-identical to before this existed.
 * ABOVE the cap: returns `task` with `body` replaced by `bodyFile`/`bodyChars` (mirrors `okLinesSpillable`'s
 * `rowsFile`/`rowsChars` pointer shape) plus a `note`; every other field (id, columnKey, priority,
 * requests, merged, …) stays inline since only the body is unbounded. `key` should be deterministic per
 * task (its own resolved id) so repeated reads of the same task overwrite rather than accumulate
 * scratch-dir garbage — mirrors `spillTextIfLarge`'s own "same content overwrites" contract.
 */
export function spillableTaskGet<T extends { title: string; body: string }>(
  sessionId: string, subdir: string, key: string, task: T,
): T | (Omit<T, "body"> & { bodyFile: string; bodyChars: number; note: string }) {
  const text = `${task.title}\n\n${task.body}`;
  const spill = spillTextIfLarge(sessionId, subdir, key, text, SPILL_INLINE_BUDGET_CHARS);
  if (spill.inline) return task;
  const { body: _body, ...rest } = task;
  const note =
    `title+body are ${spill.chars} chars — too large to inline safely, so the plain text (title, a blank ` +
    `line, then the body — real line breaks, UTF-8) was written to ${spill.file}. Read it directly, or ` +
    "grep it for a substring; slice by character range via Bash if a single line is too long to page.";
  return { ...rest, bodyFile: spill.file, bodyChars: spill.chars, note };
}

/**
 * Server-side body excerpt for `tasks_get` (card 67c54f48, item 3) — replaces the workaround
 * `spillableTaskGet`'s own spill `note` above literally names ("grep it for a substring; slice by
 * character range via Bash"). Applied to the FULL, un-spilled body BEFORE `spillableTaskGet` runs, so a
 * small excerpt request never even reaches the spill boundary. Exactly one of `bodyGrep`/`bodySlice` may
 * be passed — the tool handler rejects both being set before this ever runs.
 * `bodyGrep`: case-insensitive PLAIN SUBSTRING match (never a regex/caller-compiled pattern) — `body`
 * becomes the matching lines only, newline-joined, original order; `bodyGrepMatches` is the match count
 * (0 reads as "no match", never "empty body"). `bodySlice`: a `[start, end)` range via `String.slice`
 * (out-of-range silently clamped, never an error). Either way `bodyExcerpt:true` + `bodyCharsFull` (the
 * ORIGINAL length) are stamped so the caller knows what they excerpted FROM.
 */
export function applyBodyExcerpt<T extends { body: string }>(
  task: T, opts: { bodyGrep?: string; bodySlice?: [number, number] },
): T & { bodyExcerpt: true; bodyCharsFull: number; bodyGrepMatches?: number } {
  const bodyCharsFull = task.body.length;
  if (opts.bodyGrep !== undefined) {
    const needle = opts.bodyGrep.toLowerCase();
    const matches = task.body.split("\n").filter((line) => line.toLowerCase().includes(needle));
    return { ...task, body: matches.join("\n"), bodyExcerpt: true, bodyCharsFull, bodyGrepMatches: matches.length };
  }
  const [start, end] = opts.bodySlice!;
  return { ...task, body: task.body.slice(start, end), bodyExcerpt: true, bodyCharsFull };
}

/**
 * {@link spillableTaskGet}'s sibling for a WRITE result, applied to whatever {@link updateProjectTask}
 * returned. Shared by both writers of THAT function's return shape — `tasks_update` (mcp/server.ts) and
 * `project_task_update` (mcp/platform.ts) — so the two callers don't grow independently-drifting spill
 * copies. This needed its OWN card rather than folding into 7aeea78b — see docs/decisions/f651aff0-....md
 * for why that card's own sweep could never have found this gap.
 * @decision f651aff0
 *
 * `updateProjectTask` returns FIVE shapes, and only two of them carry an unbounded body:
 *  - `TaskUpdateAck` (a field-only patch that never touched title/body) — no `body` key at all present
 *    on the type, nothing to spill.
 *  - a bare `{error}` (e.g. an unknown column, a refused held-clear) — no `current`, nothing to spill.
 *  - the full `Task` (a successful title/body/appendBody write) — spill IT directly, same as
 *    `spillableTaskGet` does for a read.
 *  - `TaskUpdateConflict` / `TaskUpdateTruncationGuard` — both carry `current: Task`, the CURRENT
 *    on-disk task the caller must reconcile against (returned so a caller can merge its edit into it) —
 *    spill THAT nested field, never the envelope itself (the envelope has no top-level `body`).
 *
 * `createProjectTaskChecked`'s result (a bare `Task | {error}`, no `TaskUpdateAck`/`current` shapes)
 * does NOT go through this — it already returns a `Task` or an `{error}`, so callers spill it directly
 * via {@link spillableTaskGet}, same as a `tasks_get`.
 *
 * Keyed by the RESOLVED full task id read off `result` itself (`result.id` / `result.current.id`), NOT
 * a caller-supplied id — the caller's own `taskId` arg may be an unambiguous 8-char PREFIX
 * (`tasks_update`/`project_task_update` both accept one), and two different prefixes naming the SAME
 * task must land on the SAME scratch path (`spillTextIfLarge`'s "same content overwrites" contract) —
 * mirrors {@link listProjectTaskRequests}'s identical discipline for the exact same reason.
 */
export function spillableTaskUpdateResult<
  T extends Task | TaskUpdateAck | { error: string } | TaskUpdateConflict | TaskUpdateTruncationGuard,
>(sessionId: string, subdir: string, result: T) {
  if ("current" in result) return { ...result, current: spillableTaskGet(sessionId, subdir, result.current.id, result.current) };
  if ("body" in result) return spillableTaskGet(sessionId, subdir, result.id, result);
  return result;
}

/** The lightweight row {@link listProjectTaskRequests} returns per connected request — title-altitude, not
 *  the full body/answer (use {@link getProjectTaskRequest} for that). */
export interface TaskRequestSummaryRow {
  id: string; type: QuestionType; title: string; state: QuestionState; answeredAt: string | null;
}

/**
 * List every request connected to ONE task (pending + answered + consumed + cancelled alike), NON-CONSUMING — a
 * stable, re-readable reference distinct from `question_pull`'s agent-scoped drain-and-consume (card
 * 988bb585). `taskId` accepts the full id OR an unambiguous 8-char id-prefix (mirrors getProjectTask).
 * Project-scoped symmetrically with {@link getProjectTaskRequest}'s single-request get — a foreign-
 * project question carrying this project's task id is filtered out (see `db.listQuestionsForTask`).
 *
 * Returns the RESOLVED full task id alongside `rows` (not just the rows) so a caller that spills the
 * NDJSON rendering of `rows` to a scratch file can key that spill by the CANONICAL id rather than by
 * whatever prefix string the caller happened to pass — two different unambiguous prefixes naming the
 * SAME task must land on the SAME scratch path (spillTextIfLarge's "same content overwrites" contract),
 * which the raw, unresolved `taskId` argument can't guarantee.
 */
export function listProjectTaskRequests(db: Db, projectId: string, taskId: string): { taskId: string; rows: TaskRequestSummaryRow[] } | { error: string } {
  const owned = resolveProjectTaskId(db, projectId, taskId);
  if ("error" in owned) return owned;
  const rows = db.listQuestionsForTask(projectId, owned.id).map((q) => ({ id: q.id, type: q.type, title: q.title, state: q.state, answeredAt: q.answeredAt }));
  return { taskId: owned.id, rows };
}

/**
 * Resolve a Request `id` (full id or an unambiguous {@link MIN_ID_PREFIX_LEN}-char prefix) against THIS
 * project's own requests first — mirrors {@link resolveProjectTaskId}'s id/prefix policy, closing card
 * b4b246dd's defect 1 (the `id` branch used to be an exact-only `db.getQuestion` lookup while the sibling
 * `taskId` branch already resolved prefixes). An exact `db.getQuestion(id)` lookup runs first (round 2,
 * mirrors {@link getByIdPrefix}'s `getExact` fast path) so the common full-id call skips loading/scanning
 * every project request; a hit from another project falls through unchanged to the scan below, whose
 * candidates come from {@link Db.listQuestionsForAudit} scoped to `projectId` (every state,
 * non-consuming). On a project-local miss, mirror resolveProjectTaskId's "elsewhere" disambiguation: a
 * second prefix pass over every OTHER project's requests distinguishes "no such request anywhere" from
 * "exists on another project's board (out of scope for this session)".
 */
function resolveProjectQuestionId(db: Db, projectId: string, id: string): Question | { error: string } {
  const exact = db.getQuestion(id);
  if (exact && exact.projectId === projectId) return exact;
  const own = resolveIdPrefix(db.listQuestionsForAudit({ projectId }), id);
  if (own.kind === "found") return own.record;
  if (own.kind === "ambiguous") {
    return { error: `ambiguous request id-prefix '${id}' — it matches ${own.ids.join(", ")}; pass more characters or the full id` };
  }
  const elsewhere = resolveIdPrefix(
    db.listQuestionsForAudit({}).filter((q) => q.projectId !== projectId),
    id,
  );
  if (elsewhere.kind !== "none") {
    return { error: `request '${id}' not found in this project — it exists on another project's board (out of scope for this session)` };
  }
  return { error: "request not found in this project" };
}

/**
 * Read ONE connected request in full (body/options/recommendation/state + its answer-by-type),
 * project-scoped — the get-side sibling of {@link listProjectTaskRequests}. NON-CONSUMING: never flips
 * `state`, unlike `question_pull`. NEVER returns `secret_blob` for a "credential" request — see
 * {@link taskRequestGetItem} (mirrors `questionPullItem`'s credential branch exactly). `id` accepts the
 * full id OR an unambiguous {@link MIN_ID_PREFIX_LEN}-char prefix (card b4b246dd) — see
 * {@link resolveProjectQuestionId}. An optional `taskId` further scopes the lookup — if given (full id or
 * an unambiguous prefix), the request must be connected to THAT task or this errors instead of silently
 * returning a request tied to a different one.
 */
export function getProjectTaskRequest(
  db: Db, projectId: string, id: string, taskId?: string, callerSessionId?: string,
): Record<string, unknown> | { error: string } {
  const resolved = resolveProjectQuestionId(db, projectId, id);
  if ("error" in resolved) return resolved;
  const q = resolved;
  if (taskId) {
    const owned = resolveProjectTaskId(db, projectId, taskId);
    if ("error" in owned) return owned;
    // Prefix-tolerant, mirroring db.listQuestionsForTask: a legacy question's stored `q.taskId` may be
    // an 8-char prefix of the full task id rather than the full id itself.
    const linked = q.taskId === owned.id || (!!q.taskId && q.taskId.length === 8 && owned.id.startsWith(`${q.taskId}-`));
    if (!linked) return { error: "request is not connected to that task" };
  }
  return taskRequestGetItem(q, db, callerSessionId);
}

// checkTitleHtmlEntities (card 267fd215) now lives in ../tasks/title-guard.js — a leaf module reused by
// the write boundary here, sessions/service.ts's pre-gate merge check, and git/worktrees.ts's
// squash-subject check (card f324e8fa); it can't live here any more because worktrees.ts's own
// getTaskMergedInfo is imported INTO this file above, and it needs this predicate too, which would cycle.
// See that module for the full doc. Imported above; re-exported here for existing external consumers.

export function createProjectTask(
  db: Db, projectId: string,
  input: { title: string; body?: string; columnKey?: string; priority?: TaskPriority; repoKey?: string | null },
): Task | { error: string } {
  const now = new Date().toISOString();
  const project = db.getProject(projectId);
  const cols = resolveConfig(project?.config).kanbanColumns;
  // Column guard (the create-side mirror of updateProjectTask's move guard): an EXPLICIT columnKey must name
  // a column that EXISTS on this project's board, so a typo'd key can never store a card OFF-BOARD — apparent
  // success but an invisible card (Board.tsx filters strictly). Applied in the SHARED backing function, so the
  // in-project tasks_create and the cross-project project_task_create reject an unknown key identically.
  if (input.columnKey !== undefined && !cols.some((c) => c.key === input.columnKey)) {
    return { error: `unknown column "${input.columnKey}" on this project's board (valid: ${cols.map((c) => c.key).join(", ")})` };
  }
  // repoKey guard (multi-repo epic 49136451, phase 1): an EXPLICIT repoKey must name an entry in this
  // project's `repos` registry (or the reserved "primary") — a typo'd key must never store a card
  // silently pointed at nothing. Shares the ONE validator `resolveRepoKeyOrError` with updateProjectTask
  // and the REST task routes, so "unknown key" reads identically everywhere a task can be written.
  let repoKey: string | null = null;
  if (input.repoKey !== undefined) {
    const check = resolveRepoKeyOrError(project?.repos ?? [], input.repoKey);
    if (!check.ok) return { error: check.error };
    repoKey = check.value;
  }
  // New cards land in the project's `defaultLanding` column (role-resolved, not the hardcoded key) so a
  // renamed/reordered landing lane still receives them; "backlog" is a defensive backstop only.
  const landing = columnKeyForRole(cols, "defaultLanding") ?? "backlog";
  const task: Task = {
    id: randomUUID(),
    projectId,
    title: input.title,
    body: input.body ?? "",
    columnKey: input.columnKey ?? landing,
    position: Date.now(),
    priority: input.priority ?? DEFAULT_TASK_PRIORITY,
    repoKey,
    createdAt: now,
    updatedAt: now,
    version: 1,
  };
  db.insertTask(task);
  return task;
}

/** {@link createProjectTaskChecked}'s override params — any ONE of these skips the duplicate advisory. */
export interface CreateTaskDedupeOptions {
  /** Explicit "yes, I know, don't bother telling me." */
  allowDuplicate?: boolean;
  /** This new card supersedes an existing one (full id or an unambiguous prefix) — noted on the new
   *  card's body. Skips the advisory like `allowDuplicate`. */
  supersedes?: string;
  /** This new card is related to (but not a straight duplicate of) an existing one — same effect as
   *  `supersedes`, different relationship recorded on the body. */
  relatedTo?: string | string[];
}

/**
 * ⛔ §SCOPE FENCE — called from EXACTLY TWO places: the agent-facing `tasks_create` MCP tool and the
 * Platform Lead's `project_task_create`. Never substitute this for the raw {@link createProjectTask}
 * helper on any OTHER path that reaches it (companion `board_create`, and transitively every automated
 * boarding path) — those silently drop a message instead of failing a retryable agent call. Do not
 * "simplify" by moving the duplicate check into `createProjectTask`/`db.insertTask` — that is exactly the
 * regression these cards' DoD guards against.
 * @decision 5b221bf2
 *
 * @decision d6890435 — ADVISORY ONLY, never a refusal: a suspected duplicate never blocks the create; it
 * rides along as a `related` field on the successful result instead. Never reintroduce a hard refusal
 * here — a card that silently never gets filed is worse than a visible advisory that gets ignored.
 *
 * A `supersedes`/`relatedTo` target is resolved the same way every other task-id param on this surface
 * is (full id or unambiguous 8-char prefix, against THIS `projectId`'s board — for `project_task_create`
 * that is the DESTINATION project, never the Lead's own) and noted on the new card's body; an
 * unresolvable target is rejected (whole create rejected, nothing written) rather than silently ignored.
 *
 * m7: a `supersedes` relationship is recorded on BOTH cards, not just the new one — see
 * docs/decisions/0ef0270b-....md for the back-note mechanism and its race-freedom argument.
 * @decision 0ef0270b
 *
 * Card 3df86c87: `relatedTo` no longer writes a `Related to:` prose line on either card — it creates a real
 * `related` relation (visible from both cards). `supersedes` is unchanged. The create's optional structure
 * fields (`parentId`, `blockedBy`, `blocks`, `related`, `discoveredFrom`) are validated BEFORE the card is
 * written, so a rejected structure never leaves a half-created card behind.
 */
export function createProjectTaskChecked(
  db: Db, projectId: string,
  input: { title: string; body?: string; columnKey?: string; priority?: TaskPriority; repoKey?: string | null } & Omit<TaskStructureInput, "related">,
  dedupe?: CreateTaskDedupeOptions,
  /** Card 267fd215 — bypasses {@link checkTitleHtmlEntities}'s rejection for a title genuinely about
   *  escaped HTML. A separate param, not folded into `dedupe`: it skips a DIFFERENT refusal (the entity
   *  guard, not the duplicate-detection one `CreateTaskDedupeOptions`'s own doc scopes itself to). */
  allowHtmlEntitiesInTitle?: boolean,
  /** Card 3a833d94 — bypasses {@link checkTitleConventionalType}'s rejection of a title carrying a
   *  `type(scope):`-shaped prefix whose type isn't in the allowed Conventional Commits set. A third
   *  separate param, same convention as `allowHtmlEntitiesInTitle`: it skips a THIRD, independent
   *  refusal, not folded into either of the others. */
  allowNonConventionalType?: boolean,
): (Task & { related?: DuplicateMatch }) | { error: string } {
  // @decision e7dabf95 — strip BEFORE every title guard below (db.ts strips again, now a redundant
  // backstop): a control byte hidden inside a guard-rejected token can hide the pattern from that guard,
  // then get silently stripped later — reassembling exactly the shape the guard exists to reject.
  const strippedTitle = stripEscapeAndControlChars(input.title).text;
  if (!strippedTitle.trim()) {
    return { error: "title must not be empty (or contain only escape/control bytes) after stripping — retry with real title text" };
  }
  input = { ...input, title: strippedTitle };
  const titleGuard = checkTitleHtmlEntities(input.title, allowHtmlEntitiesInTitle);
  if (titleGuard) return titleGuard;
  const typeGuard = checkTitleConventionalType(input.title, allowNonConventionalType);
  if (typeGuard) return typeGuard;
  const { parentId, blockedBy, blocks, discoveredFrom, ...coreInput } = input;
  const relatedToRaw = dedupe?.relatedTo === undefined ? [] : Array.isArray(dedupe.relatedTo) ? dedupe.relatedTo : [dedupe.relatedTo];
  let body = coreInput.body ?? "";
  let relationNote: string | undefined;
  let backlinkTarget: Task | undefined;
  const relatedToIds: string[] = [];
  if (dedupe?.supersedes && relatedToRaw.length > 0) {
    // Never silently prefer one over the other (house "never silently ignore" posture) — a caller
    // that passed both meant something distinct by each; ask them to pick one instead of guessing.
    return { error: "pass only ONE of supersedes/relatedTo, not both" };
  }
  if (dedupe?.supersedes) {
    const resolved = resolveProjectTaskId(db, projectId, dedupe.supersedes);
    if ("error" in resolved) return resolved;
    relationNote = `Supersedes: ${resolved.id}`;
    backlinkTarget = resolved;
  }
  for (const raw of relatedToRaw) {
    const resolved = resolveProjectTaskId(db, projectId, raw);
    if ("error" in resolved) return resolved;
    if (!relatedToIds.includes(resolved.id)) relatedToIds.push(resolved.id);
  }
  // Card 3df86c87: ONE plan for the whole create (parent + blocks + related), validated against the combined
  // graph with a synthetic node for the not-yet-existing card, BEFORE anything is written.
  const structure: TaskStructureInput = { parentId, blockedBy, blocks, discoveredFrom, ...(relatedToIds.length > 0 ? { related: relatedToIds } : {}) };
  let plan: StructurePlan | undefined;
  if (hasStructureInput(structure)) {
    const planned = planTaskStructure(db, projectId, undefined, structure);
    if ("error" in planned) return planned;
    plan = planned.plan;
  }
  // Card d6890435: never refuses — a suspect is surfaced as an ADVISORY on the successful create below,
  // never a block. `bypassed` still skips computing it at all (an explicit relation already says
  // everything the advisory would, and `allowDuplicate` is the caller's explicit "don't bother" ack).
  const bypassed = !!(dedupe?.allowDuplicate || dedupe?.supersedes || relatedToRaw.length > 0);
  let related: DuplicateMatch | undefined;
  if (!bypassed) {
    // Card b6eab182: findSuspectedDuplicate requires a STRONG identifier (session/task id, branch
    // name) for every match — a weak-only match (shared code identifier/naming convention alone) can
    // no longer occur, so every advisory names a genuinely rare shared identifier, not incidental prose
    // overlap.
    const candidateText = `${coreInput.title}\n${body}`;
    related = findSuspectedDuplicate(db.listTasks(projectId), candidateText) ?? undefined;
  }
  if (relationNote) body = body ? `${body}\n\n${relationNote}` : relationNote;
  // The card row and its planned structure land in ONE transaction: either both or neither.
  const created = db.runInTransaction(() => {
    const c = createProjectTask(db, projectId, { ...coreInput, body });
    if (!("error" in c) && plan) applyTaskPlan(db, projectId, c.id, plan);
    return c;
  });
  // m7 back-link (see the doc above): the loser card must be reachable FROM the new one AND reach it
  // back — a one-directional note only solves the problem for a reader who already found the winner.
  if (backlinkTarget && !("error" in created)) {
    const backNote = `Superseded by: ${created.id}`;
    const targetBody = backlinkTarget.body ? `${backlinkTarget.body}\n\n${backNote}` : backNote;
    db.updateTask(backlinkTarget.id, { body: targetBody });
  }
  if ("error" in created) return created;
  const fresh = db.getTask(created.id) ?? created; // carries parentId when one was set
  return related ? { ...fresh, related } : fresh;
}

/**
 * The trimmed ack {@link updateProjectTask} returns for a patch that does NOT touch `body` (card
 * 3be9389b) — a column/priority/deferred/held-only move (the common case during board repair)
 * used to echo the ENTIRE updated task back, including a full multi-hundred-word body the caller
 * never asked to see. Still a valid task-ish object (id + the small fields), just without the
 * heavy field — plus `changed`, the patch keys the caller actually passed.
 */
export type TaskUpdateAck = Pick<Task, "id" | "title" | "columnKey" | "priority" | "position" | "updatedAt" | "held" | "deferred" | "heldBy" | "heldRequestId" | "repoKey" | "deferredUntilTaskId" | "deferredAt" | "deferredReason" | "deferredUntilEvent" | "version"> & {
  changed: string[];
};

/**
 * {@link updateProjectTask}'s rejection shape for a stale-or-omitted `baseVersion` on a title/body write
 * (card d0978321) — mirrors `memory_write`'s `MemoryWriteConflict` exactly, same error text, same
 * "return the current record so the caller can reconcile" contract: one idiom for the same concept
 * across both stores. `current` is the raw current task (not merged/requests-enriched — the caller
 * already has read access via `tasks_get`/`getProjectTask` if it wants that).
 */
export interface TaskUpdateConflict {
  error: string;
  conflict: true;
  current: Task;
}

/**
 * Card 09d68835 — a first-hand specimen: a manager passed a one-sentence annotation as the FULL
 * replacement `body` on a ~13,300-character card and silently destroyed it (`body` is documented as a
 * full replace, no undo, no partial-update mode — that documented behavior is NOT what this guards; see
 * the DESTRUCTIVE-SIZE guard below). `MIN_SUBSTANTIAL_BODY_CHARS`/`MAX_SURVIVING_FRACTION` are PROPOSALS
 * (the card's own words), not derived from any measurement — 1 KB is "large enough that losing it is a
 * real loss", and 25% is "small enough that no genuine rewrite lands there by accident" (project memory
 * `shipping-a-detector-is-not-someone-reading-it`: a blocking precondition on the ACTION is the only
 * remedy shown to work here — a louder tool description would sit in the attention path and get read
 * past, same as it did for the manager who filed this card). Reused as-is (same two thresholds, not a
 * second pair) by the sibling `deferredReason`-truncation guard below (card a53b24ce) — one destructive-
 * replace shape, one set of numbers, regardless of which field it fires on.
 */
export const MIN_SUBSTANTIAL_BODY_CHARS = 1024;
export const MAX_SURVIVING_FRACTION = 0.25;

/**
 * {@link updateProjectTask}'s rejection shape for a `body` (card 09d68835) or `deferredReason` (card
 * a53b24ce, same thresholds/mechanism, reused rather than duplicated) write that would discard the large
 * majority of an existing substantial value — same "return the current record to reconcile against"
 * contract as {@link TaskUpdateConflict}, but a DISTINCT discriminant field (`truncation`, not
 * `conflict`) since the two guards fire for unrelated reasons and a caller may want to tell them apart:
 * `conflict` means "someone else changed this since you last read it"; `truncation` means "the value YOU
 * are about to write looks like an accident, regardless of who last touched it". `currentLength`/
 * `proposedLength` are named in the error text too (the DoD's own requirement) but also broken out here
 * so a caller doesn't have to re-measure `current.body`/`current.deferredReason`/re-parse the message to
 * get them.
 */
export interface TaskUpdateTruncationGuard {
  error: string;
  truncation: true;
  current: Task;
  currentLength: number;
  proposedLength: number;
}

/**
 * The calling agent session's identity, threaded through {@link updateProjectTask} to (a) stamp the
 * `task_held_cleared` audit event's `managerSessionId` (card 9b0373c0), and (b) — since the repoKey
 * authority fix below — gate a `repoKey` write to a manager/platform actor. `role` was NOT used for
 * authorization before that fix (the doc here used to say so explicitly); it now is, for repoKey ONLY —
 * every other field this function writes stays open to any agent-facing caller, unchanged. This function
 * is reachable ONLY from agent MCP surfaces (see its doc below); the human-only REST route (POST
 * /api/tasks/:id) writes via db.updateTask directly and never reaches this guard (human is the top
 * authority, same posture as the held-clear guard). Omitted (e.g. an existing test calling this directly)
 * falls back to `sessionId: ""` / `role: undefined` — "" mirrors the established "no session was spawned"
 * convention already used by `schedule_fire_deferred`/`schedule_fire_failed`; an undefined role is treated
 * as NOT manager/platform, so a caller that skips this param can never accidentally gain repoKey authority.
 */
export interface TaskUpdateActor {
  sessionId: string;
  role?: string | null;
}

/**
 * Card 8636f761 — the ONE shared formatter behind every ADDITIVE task-body write: a manager's
 * re-escalation evidence ({@link SessionsService.appendEscalationDetail} in sessions/service.ts) and a
 * Lead's triage note ({@link updateProjectTask}'s `appendBody` below). Two blank lines, a
 * `## <heading> — <timestamp>` marker, then the given lines — appended to whatever body is already
 * there, NEVER replacing it. Kept here (not duplicated in service.ts) so the two additive paths can't
 * drift into two different section formats — the exact "divergent copies of a shared unit" defect class
 * this project keeps re-discovering.
 */
export function appendTaskBodySection(currentBody: string | null | undefined, heading: string, lines: string[], now: string): string {
  const section = ["", "", `## ${heading} — ${now}`, ...lines].join("\n");
  return `${currentBody ?? ""}${section}`;
}

/**
 * Card c4355598 (item (ii) of `889ae619`'s LEAD RULING): a terminal-lane move's ONLY advisory about a
 * still-pending owner Request connected to the card. Named per-request — `id` + `title` (the Request's
 * own REQUIRED `title` field, i.e. the actual question asked, never the optional freeform `body`) — on
 * purpose: the ruling's binding condition is "ship it ONLY IF the warning names the SPECIFIC pending ask,"
 * because a generic "heads up" at this exact agent boundary was MEASURED at 0-acted-on (project memory
 * `shipping-a-detector-is-not-someone-reading-it`). See {@link updateProjectTask}'s own terminal-move
 * block for where this is computed and why it can NEVER block the move (grounded in a specimen — card
 * `3b2aa339` — where the terminal close was correct and a block would have refused it).
 */
export interface PendingRequestWarning {
  id: string;
  title: string;
}

/**
 * Refusal text for a `position` write that is not a finite number, else null. `tasks.position` is a REAL
 * NOT NULL column, so a string/NaN/Infinity/null must never reach `db.updateTask` (null would be a constraint
 * throw, not a "clear"). Shared by the REST route and `updateProjectTask`.
 */
export function invalidTaskPositionError(position: unknown): string | null {
  return typeof position === "number" && Number.isFinite(position) ? null : "position must be a finite number";
}

export async function updateProjectTask(
  db: Db, projectId: string, taskId: string,
  patch: Partial<Pick<Task, "title" | "body" | "columnKey" | "position" | "priority" | "held" | "deferred" | "repoKey" | "deferredUntilTaskId" | "deferredReason" | "deferredUntilEvent" | "heldRequestId">> & TaskStructureInput,
  actor?: TaskUpdateActor,
  /**
   * Card d0978321 — the `version` the caller last read for this task (`tasks_get`/`tasks_list`/a prior
   * `tasks_update` response), REQUIRED to write `title`/`body` on an EXISTING task; irrelevant for
   * field-only patches (see the gate below). Mirrors `memory_write`'s `baseVersion` exactly. NOT required
   * (and overridden internally) when `appendBody` is used instead of `body` — see its own doc below.
   */
  baseVersion?: number,
  /**
   * Card 09d68835 — the explicit, named override for the destructive-body-truncation guard below,
   * mirroring `tasks_create`'s `allowDuplicate`: "a refusal you cannot satisfy is worse than a notice
   * you ignore" (the card's own words) — so the guard must always be escapable, but only by a
   * DELIBERATE flag, never inferable from anything else in the patch.
   */
  allowTruncate?: boolean,
  /**
   * An ADDITIVE alternative to `body`: appends a timestamped "## Triage note — <ts>" section instead of
   * replacing the whole body. See docs/decisions/8636f761-....md for why this exists.
   * @decision 8636f761
   *
   * ⛔ Mutually exclusive with `body` (both together is a whole-patch REJECT, nothing written) — a replace
   * and an append are different intents and mixing them is never correct. DELIBERATELY UNVERSIONED: the
   * write's version is computed from a fresh read taken immediately before appending, not from the
   * caller — see the re-fetch below. This does NOT disable the destructive-truncation guard: the computed
   * body still flows through `patch.body` and the ordinary guard below, so a BUGGY append implementation
   * that somehow shrinks the body is still caught.
   */
  appendBody?: string,
  /** Card 267fd215 — bypasses {@link checkTitleHtmlEntities}'s rejection of a `title` write carrying an
   *  HTML entity, for a title genuinely about escaped HTML. Only consulted when `patch.title` is set;
   *  irrelevant otherwise, same convention as `allowTruncate` above being irrelevant when `patch.body`
   *  is absent. */
  allowHtmlEntities?: boolean,
  /** Card 3a833d94 — bypasses {@link checkTitleConventionalType}'s rejection of a `title` write carrying a
   *  `type(scope):`-shaped prefix whose type isn't in the allowed Conventional Commits set. Same
   *  only-consulted-when-`patch.title`-is-set convention as `allowHtmlEntities` above. */
  allowNonConventionalType?: boolean,
  /** When true, an `appendBody` write returns the trimmed {@link TaskUpdateAck} (whose `changed` lists
   *  `body`) instead of echoing the whole updated task. Default false: every other caller (companion
   *  board_update, Platform project_task_update) keeps the full row. Ignored for a `body` replace. */
  ackOnlyForAppend?: boolean,
): Promise<
  | (Task & { pendingRequestWarning?: PendingRequestWarning[] })
  | (TaskUpdateAck & { pendingRequestWarning?: PendingRequestWarning[] })
  | { error: string }
  | TaskUpdateConflict
  | TaskUpdateTruncationGuard
> {
  // Guard: the task must belong to this project — and taskId may be a full id OR an unambiguous
  // 8-char id-prefix (card 342e433d). Resolve to the FULL id before writing: `db.updateTask` takes
  // an exact id, so a prefix must never be written straight through.
  let owned = resolveProjectTaskId(db, projectId, taskId);
  if ("error" in owned) return owned;
  // A non-finite `position` rejects the WHOLE patch (nothing written), like every other guard here.
  if (patch.position !== undefined) {
    const positionError = invalidTaskPositionError(patch.position);
    if (positionError) return { error: positionError };
  }
  // Card 267fd215 — checked BEFORE the appendBody/column/repoKey guards below (same whole-patch-reject
  // convention as every other guard in this function): a `title` write carrying an HTML entity would
  // become a permanent, unrewritable commit subject on a solo merge. `appendBody` never touches `title`,
  // so this doesn't need to run after that block.
  if (patch.title !== undefined) {
    // @decision e7dabf95 — strip BEFORE the guards, same reasoning as createProjectTaskChecked's own
    // anchor (§2a of the decision record): a raw-title guard can be blinded by a hidden control byte that
    // db.ts's later strip then silently uncovers.
    const strippedTitle = stripEscapeAndControlChars(patch.title).text;
    if (!strippedTitle.trim()) {
      return { error: "title must not be empty (or contain only escape/control bytes) after stripping — retry with real title text" };
    }
    patch = { ...patch, title: strippedTitle };
    const titleGuard = checkTitleHtmlEntities(strippedTitle, allowHtmlEntities);
    if (titleGuard) return titleGuard;
    const typeGuard = checkTitleConventionalType(strippedTitle, allowNonConventionalType);
    if (typeGuard) return typeGuard;
  }
  if (appendBody !== undefined) {
    if (patch.body !== undefined) return { error: "pass either body or appendBody, not both" };
    // Re-read fresh immediately before composing the new body — mirrors the `freshForFold` pattern used
    // by the deferred-clear body fold further down this function: an append composes onto whatever is on
    // disk RIGHT NOW, closing the window a stale `owned` (read at the very top of this call) would leave.
    const fresh = db.getTask(owned.id) ?? owned;
    owned = fresh;
    baseVersion = fresh.version;
    patch = { ...patch, body: appendTaskBodySection(fresh.body, "Triage note", [appendBody], new Date().toISOString()) };
  }
  const project = db.getProject(projectId);
  // Column-move guard: a move must target a column that EXISTS on this project's board — the HARD
  // INVARIANT board-column lifecycle code upholds. Shared backing function, so tasks_update and
  // project_task_update honor it identically; resolved columns, so a custom/renamed column works.
  // Terminal-lane pending-Request warning is computed alongside it — see docs/decisions/c4355598-....md
  // for why it's wrapped in its own try/catch and can never block the move.
  // @decision c4355598
  let pendingRequestWarning: PendingRequestWarning[] | undefined;
  if (patch.columnKey !== undefined) {
    const cols = resolveConfig(project?.config).kanbanColumns;
    if (!cols.some((c) => c.key === patch.columnKey)) {
      return { error: `unknown column "${patch.columnKey}" on this project's board (valid: ${cols.map((c) => c.key).join(", ")})` };
    }
    if (patch.columnKey === columnKeyForRole(cols, "terminal")) {
      try {
        const pending = db.listQuestionsForTask(projectId, owned.id).filter((q) => q.state === "pending");
        if (pending.length > 0) pendingRequestWarning = pending.map((q) => ({ id: q.id, title: q.title }));
      } catch (e) {
        console.warn(`[mcp/tasks] terminal-lane pending-Request warning lookup failed for task ${owned.id} (the move itself is unaffected):`, e);
      }
    }
  }
  // repoKey guard: three checks, all whole-patch-reject (same convention as the held-clear guard below) —
  // WRITE is manager/platform-only (a dispatch decision), the shared unknown-key validator, and a
  // task-scoped retarget guard against a live worktree.
  //
  // @decision 49136451
  if (patch.repoKey !== undefined) {
    if (actor?.role !== "manager" && actor?.role !== "platform") {
      return { error: "repoKey is a dispatch decision — only a manager or the Platform Lead may set it, not a worker" };
    }
    const check = resolveRepoKeyOrError(project?.repos ?? [], patch.repoKey);
    if (!check.ok) return { error: check.error };
    if (project && check.value !== (owned.repoKey ?? null)) {
      const retargetCheck = await checkTaskRepoKeyRebind(db, project, owned.id);
      if (!retargetCheck.ok) return { error: retargetCheck.error };
    }
    patch = { ...patch, repoKey: check.value };
  }
  // deferredUntilTaskId guard — set-time validation, whole-patch-reject: each non-null id must resolve
  // to a REAL task on THIS board, self-reference rejected, normalized to its FULL id (a stored prefix
  // would fail read-time exact-id lookup).
  //
  // @decision 793ac76d
  //
  // @decision 022659ac
  let resolvedDeferral: string[] | null | undefined;
  if (patch.deferredUntilTaskId === null) resolvedDeferral = null;
  if (patch.deferredUntilTaskId !== undefined && patch.deferredUntilTaskId !== null) {
    const rawIds = Array.isArray(patch.deferredUntilTaskId) ? patch.deferredUntilTaskId : [patch.deferredUntilTaskId];
    if (rawIds.length === 0) {
      return { error: "deferredUntilTaskId cannot be an empty array — omit the field, or pass null to clear an existing pairing" };
    }
    const resolvedIds: string[] = [];
    for (const raw of rawIds) {
      if (raw === owned.id) {
        return { error: "deferredUntilTaskId cannot reference the task itself" };
      }
      const blocker = resolveProjectTaskId(db, projectId, raw);
      if ("error" in blocker) return { error: `deferredUntilTaskId ${blocker.error}` };
      resolvedIds.push(blocker.id);
    }
    const dedupedIds = [...new Set(resolvedIds)];
    resolvedDeferral = dedupedIds; // cycle-checked below, in the SAME combined graph as blockedBy/blocks
    patch = { ...patch, deferredUntilTaskId: dedupedIds.length === 1 ? dedupedIds[0] : dedupedIds };
  }
  // Card 3df86c87 — parent/relation guard, whole-patch-reject like every guard above (nothing is written
  // unless every part validates). The structure keys are split OUT of `patch` here so they never reach the
  // task-row write; they are applied after the main write below, and still appear in the ack's `changed`.
  const { parentId: sParent, blockedBy: sBlockedBy, blocks: sBlocks, related: sRelated, discoveredFrom: sDiscovered, ...patchRest } = patch;
  const structure: TaskStructureInput = { parentId: sParent, blockedBy: sBlockedBy, blocks: sBlocks, related: sRelated, discoveredFrom: sDiscovered };
  const structureKeys = (Object.keys(structure) as Array<keyof TaskStructureInput>).filter((k) => structure[k] !== undefined);
  // ONE plan, validated against the combined graph (existing edges + deferral ids + blockedBy/blocks + parent);
  // applied below in the SAME transaction as the row write, without re-validating (never a silent partial write).
  let plan: StructurePlan | undefined;
  if (structureKeys.length > 0 || resolvedDeferral !== undefined) {
    const planned = planTaskStructure(db, projectId, owned.id, structure, resolvedDeferral);
    if ("error" in planned) return planned;
    plan = planned.plan;
  }
  patch = patchRest;
  // deferredUntilEvent guard (card 74716cfb) — whole-patch-reject, same convention as every guard above:
  // this field ONLY annotates which event to watch for (see Task.deferredUntilEvent's own doc — it never
  // auto-clears anything and carries no release semantics), so the sole thing worth validating at set
  // time is that a malformed value is never stored. `null` (explicit clear) needs no validation; a
  // non-null value must have a recognized `kind` and a non-empty string `key` — a reader (or the nudge
  // join at sessions/service.ts) can never rely on this field's shape otherwise.
  if (patch.deferredUntilEvent !== undefined && patch.deferredUntilEvent !== null) {
    const { kind, key } = patch.deferredUntilEvent;
    if (kind !== "gate-fail-naming" && kind !== "request-answered") {
      return { error: `deferredUntilEvent.kind "${kind}" is not recognized (expected "gate-fail-naming" or "request-answered")` };
    }
    if (typeof key !== "string" || key.trim().length === 0) {
      return { error: "deferredUntilEvent.key must be a non-empty string" };
    }
    patch = { ...patch, deferredUntilEvent: { kind, key: key.trim() } };
  }
  // heldRequestId guard (card 0ad1ca68) — whole-patch-reject, same convention as every guard above: a
  // non-null value must resolve to a REAL request that belongs to THIS project (mirrors the cross-project
  // scoping `listQuestionsForTask` already enforces for the taskId-linkage path) — an id from a foreign
  // project, or one that never existed, is rejected outright rather than silently stored as a dangling
  // pointer nobody can ever resolve. Deliberately does NOT require the request's OWN `taskId` to match
  // this card (see Task.heldRequestId's own doc for why: that's the exact limitation this field exists to
  // work around) and does NOT require the request to still be pending — an already-answered/consumed
  // request is the common, expected case (that's what "survives its request" means). `null` (explicit
  // clear) or `undefined` (omit) need no validation.
  if (patch.heldRequestId !== undefined && patch.heldRequestId !== null) {
    const linked = db.getQuestion(patch.heldRequestId);
    if (!linked || linked.projectId !== projectId) {
      return { error: `heldRequestId "${patch.heldRequestId}" does not resolve to a request in this project` };
    }
  }
  // Manual-deferral self-explaining guard (card c90e9525): a write that would LEAVE the card manually
  // deferred (deferred:true, no deferredUntilTaskId) with no reason recorded either before or after this
  // patch is refused outright — a date alone does not satisfy this, a REASON is the thing gated.
  // `deferredAt` is never caller-suppliable; it's stamped server-side only, below.
  // Gated on the PATCH'S DELTA (`touchesDeferralFields`), never on the resulting state alone — see
  // docs/decisions/57f346e6-....md for the regression this closes.
  // @decision 57f346e6
  const resultingDeferred = patch.deferred !== undefined ? patch.deferred === true : owned.deferred === true;
  const resultingDeferredUntilTaskId = patch.deferredUntilTaskId !== undefined ? patch.deferredUntilTaskId : (owned.deferredUntilTaskId ?? null);
  const isManualDeferral = resultingDeferred && resultingDeferredUntilTaskId == null;
  const touchesDeferralFields = patch.deferred !== undefined || patch.deferredUntilTaskId !== undefined || patch.deferredReason !== undefined;
  let deferredReasonPatch: string | null | undefined;
  if (patch.deferredReason !== undefined) {
    const trimmed = patch.deferredReason == null ? null : patch.deferredReason.trim();
    deferredReasonPatch = trimmed && trimmed.length > 0 ? trimmed : null;
  }
  // Card 1d27c3cd: captured BEFORE deferredReasonPatch nulls it below — the reason a manual clear is
  // about to discard, folded into the body as a closure record (see foldReleasedDeferralIntoBody's own
  // doc). Merged into `dbPatch` (never `patch`) below, mirroring heldByPatch/deferredAtPatch — a
  // server-computed addition, not caller-supplied content, so it must never trip the title/body
  // baseVersion gate a caller-supplied `body` would.
  let bodyFoldPatch: string | undefined;
  // Card 363f5c2d (M6) — a manual `deferred:false` release must clear deferredUntilTaskId and
  // deferredUntilEvent in the SAME write, mirroring cf62c1ef's auto-clear fix on the OTHER release path:
  // leaving either set is the identical footgun (a stale deferredUntilTaskId silently re-arms and makes
  // `isManualDeferral` below misread the NEXT `deferred:true` as route-(a), skipping the c90e9525
  // reason-required guard entirely; a stale deferredUntilEvent keeps pointing at a trigger that no longer
  // means anything once the card isn't deferred). Server-computed, merged into `dbPatch` only (never
  // `patch`, same exclusion-from-`changed` convention as deferredAt/heldBy) — and only when the CALLER
  // hasn't already told us what to do with the field in THIS SAME patch; an explicit simultaneous value is
  // respected, never silently overridden.
  // @decision 363f5c2d
  //
  // Card f5292cf9: a FORCED clear (the caller left `deferredUntilTaskId` untouched) is tracked separately
  // as `releaseDeferralEdgesAsHistory` rather than folded into `deferredUntilTaskIdPatch` — see
  // computeDeferralReleasePatch's own doc for why: it must go through `db.releaseDeferralEdges` (keeps the
  // edge as `released` history, mirroring the auto-release path) rather than the generic
  // `deferredUntilTaskId`-key row patch (which DELETES the alias edge with no history — correct only for
  // an EXPLICIT caller clear, which never sets this flag in the first place).
  let deferredUntilEventPatch: DeferredUntilEvent | null | undefined;
  let releaseDeferralEdgesAsHistory = false;
  if (patch.deferred === false) {
    // Explicit manual clear — reset deferral provenance, mirrors heldBy resetting on a held clear below.
    // Un-deferring never needs a reason of its own — only a write that would LEAVE the card manually
    // deferred does (the guard above never reaches this branch, since `patch.deferred === false` short
    // circuits before it). Shared with the REST route (card 14c756df) via computeDeferralReleasePatch —
    // see its own doc for the re-fetch-before-fold reasoning (1d27c3cd) this used to carry inline here.
    const release = computeDeferralReleasePatch(db, owned.id, owned, patch);
    deferredReasonPatch = release.deferredReasonPatch;
    releaseDeferralEdgesAsHistory = release.releaseDeferralEdgesAsHistory === true;
    deferredUntilEventPatch = release.deferredUntilEventPatch;
    bodyFoldPatch = release.bodyFoldPatch;
  } else if (touchesDeferralFields && isManualDeferral) {
    const resultingReason = deferredReasonPatch !== undefined ? deferredReasonPatch : (owned.deferredReason ?? null);
    if (!resultingReason) {
      return { error: "a manual deferral (deferred:true with no deferredUntilTaskId) needs a reason — pass deferredReason explaining why it's parked and what would release it, so a future reader can tell it apart from a forgotten card" };
    }
  }
  // Destructive-deferredReason-truncation guard (mirrors the body guard below — card 09d68835, same
  // allowTruncate override, same whole-patch-reject convention): unlike `title`/`body`, `deferredReason`
  // is a field-only patch with NEITHER protection that guard offers, yet it routinely carries a card's
  // entire decision surface. See docs/decisions/a53b24ce-....md for the specimen this guards against.
  // @decision a53b24ce
  //
  // Checked against the FINAL `deferredReasonPatch` computed above (post the `deferred:false` auto-clear
  // override) — never the raw
  // `patch.deferredReason` — so this guard fires ONLY on an actual REPLACE-with-a-sliver, never on:
  //  - a bare `{deferred:false}` (or any other flag-only patch that never touches deferredReason) —
  //    deferredReasonPatch stays `undefined`, DoD-2's regression case, byte-identical to today;
  //  - a DELIBERATE clear — `deferredReason:null` (or empty/whitespace, already normalized to `null`
  //    above) trims to `deferredReasonPatch === null`, and a clear is never guarded (DoD-3: "a guard you
  //    cannot satisfy is worse than one you ignore" — same reasoning as `allowTruncate` existing at all);
  //  - the `deferred:false` un-defer path, which force-nulls `deferredReasonPatch` regardless of what the
  //    caller separately passed for `deferredReason` in the same patch — that combination un-defers AND
  //    clears, never truncates, so there is nothing destructive to guard against.
  // `owned.deferredReason` (read fresh at the top of this call, never re-derived) is the "current" side —
  // same discipline as the body guard's `owned.body`.
  if (deferredReasonPatch != null && !allowTruncate) {
    const currentReason = owned.deferredReason ?? "";
    const proposedLength = deferredReasonPatch.length;
    if (currentReason.length >= MIN_SUBSTANTIAL_BODY_CHARS && proposedLength < currentReason.length * MAX_SURVIVING_FRACTION) {
      return {
        error: `this write would replace a ${currentReason.length}-character deferredReason with a ${proposedLength}-character one — ` +
          `that discards the large majority of it, which is usually a mistake (e.g. a placeholder written just to read ` +
          `the update ack's \`version\` back — tasks_get/tasks_list already return \`version\`, so there is never a need ` +
          `to write one to read it). \`deferredReason\` is a full replace with no undo. If this is genuinely intentional, ` +
          `retry with allowTruncate:true — or pass deferredReason:null to clear it deliberately, which is never guarded.`,
        truncation: true,
        current: owned,
        currentLength: currentReason.length,
        proposedLength,
      };
    }
  }
  // deferredAt: the instant a manual deferral starts documenting itself — a fresh false→true transition,
  // or the first time real provenance lands on a legacy row that predates these columns (owned.deferredAt
  // is still null). Never touched on a later edit that only updates the reason text on an already-dated
  // row — updatedAt already tracks "last touched"; this field means "since when has it actually been
  // deferred" (see Task.deferredAt's own doc for why updatedAt can't serve that role), so it stays put.
  // Gated by `touchesDeferralFields` for the same reason as the reason-guard above: an unrelated
  // field-only patch (e.g. a columnKey move) must leave a legacy no-reason row's deferredAt untouched
  // too, not silently backfill it to "now" as a side effect of a write that was never about deferral at
  // all — that would fabricate false provenance for the exact rows this guard exists to protect.
  let deferredAtPatch: string | null | undefined;
  if (patch.deferred === false) {
    deferredAtPatch = null;
  } else if (touchesDeferralFields && isManualDeferral && (owned.deferred !== true || !owned.deferredAt)) {
    deferredAtPatch = new Date().toISOString();
  }
  if (deferredReasonPatch !== undefined) patch = { ...patch, deferredReason: deferredReasonPatch };
  // held-clear guard (card 9b0373c0, Platform-Audit bb23d15a): this function is the ONE choke point both
  // agent-facing task-update surfaces share — the in-project `tasks_update` AND the Lead's cross-project
  // `project_task_update` (mcp/platform.ts) — reachable ONLY from an agent MCP session; the human-only
  // REST route (POST /api/tasks/:id) writes via db.updateTask directly and never reaches this guard. A
  // HUMAN-set hold (heldBy:"human") can be cleared ONLY via that REST/UI path: an agent session clearing
  // held:false here is refused outright (whole-patch reject — nothing is written, INCLUDING any other
  // fields in the same patch) whenever the card is currently human-held. An agent clearing its OWN (or
  // any other agent's) agent-set hold is unaffected — `held` stays a freely agent-settable discount
  // signal; only clearing the owner's brake is restricted. The Platform Lead gets NO exemption here
  // (owner decision, card 9b0373c0) — it's a standing, potentially prompt-injectable agent session like
  // any other, so it shares this exact guard rather than a privileged carve-out.
  let heldByPatch: Task["heldBy"] | undefined;
  if (patch.held !== undefined) {
    if (patch.held === false) {
      if (owned.held === true && owned.heldBy === "human") {
        return { error: "held was set by the owner — an agent session cannot clear it; ask the owner to clear it via the board UI" };
      }
      heldByPatch = null; // clearing always resets provenance, whatever it was
    } else {
      // Setting held:true never DOWNGRADES an existing human hold's provenance — otherwise an agent
      // could "refresh" held:true on an already-human-held card to silently reclassify it as
      // agent-held, then clear it on the very next call. Every OTHER held:true here is agent-initiated
      // (this function is agent-only), so it always stamps "agent".
      heldByPatch = owned.held === true && owned.heldBy === "human" ? "human" : "agent";
    }
  }
  const dbPatch0 = heldByPatch !== undefined ? { ...patch, heldBy: heldByPatch } : patch;
  // deferredAt is stamped/reset SERVER-SIDE only (computed above) — merged into the DB write here, never
  // into `patch` itself, so it can never leak into the caller-echoed `changed` list (mirrors heldByPatch's
  // own exclusion from `patch` for the same reason).
  const dbPatch1 = deferredAtPatch !== undefined ? { ...dbPatch0, deferredAt: deferredAtPatch } : dbPatch0;
  // Card 1d27c3cd: same exclusion-from-`patch` reasoning as deferredAt/heldBy above — this is a
  // server-folded addition to body, not the caller's own `body` edit, so it must stay out of `patch`
  // (which is what the touchesContent/baseVersion gate below and the truncation guard both read).
  // DELIBERATELY UN-VERSIONED: this write never checks `baseVersion` even though it touches `body` — the
  // re-fetch-immediately-before-fold above (freshForFold) closes the wide window, but a residual one
  // remains: an unrelated tasks_update({body, baseVersion}) landing in the single synchronous gap between
  // that re-fetch and the eventual db.updateTask/updateTaskChecked call below would still lose its edit
  // (`body` is a full replace, this write applies unconditionally). Accepted, not fixed: requiring
  // baseVersion here would mean a bare `{deferred:false}` — today's version-free contract — starts
  // demanding one whenever the card happens to carry a reason, which this card must not change. Same
  // residual risk persistDeferredStateBestEffort documents for its own fold.
  const dbPatch2 = bodyFoldPatch !== undefined ? { ...dbPatch1, body: bodyFoldPatch } : dbPatch1;
  // Card 363f5c2d (M6) / f5292cf9: same exclusion-from-`patch` reasoning as deferredAt/heldBy/bodyFoldPatch
  // above — see the deferredUntilEventPatch declaration for why this clears on a manual release.
  // `deferredUntilTaskId` itself is DELIBERATELY left OUT of `dbPatch` on a forced clear
  // (`releaseDeferralEdgesAsHistory`) — that field's generic row-patch path deletes the edge with no
  // history; the release is instead applied via `db.releaseDeferralEdges` in the write transaction below,
  // once the write it guards is confirmed to land.
  const dbPatch = deferredUntilEventPatch !== undefined ? { ...dbPatch2, deferredUntilEvent: deferredUntilEventPatch } : dbPatch2;
  // Destructive-body-truncation guard (whole-patch-reject like every guard above): `body` is a FULL
  // REPLACE with no undo — that is CORRECT, field-level PATCH semantics are not what's wrong here. What's
  // missing is friction in front of the one catastrophic shape: a substantial existing body reduced to a
  // sliver in one silent, successful write. See docs/decisions/09d68835-....md for the specimen this
  // guards against.
  // @decision 09d68835
  //
  // Fires ONLY when (a) the CURRENT body is substantial (≥MIN_SUBSTANTIAL_BODY_CHARS — a short
  // body has little to lose) AND (b) the PROPOSED body keeps less than MAX_SURVIVING_FRACTION of it (a
  // genuine rewrite that merely trims some prose stays well above this) AND (c) the caller hasn't passed
  // the explicit `allowTruncate:true` override. Checked against `owned.body` — the body as read FRESH at
  // the top of this call, i.e. what's actually on disk right now — never against some caller-supplied
  // "previous" value, so it can't be fooled by a stale belief about the current body. Runs BEFORE the
  // baseVersion/write gate below: a truncating write gets the truncation error even when its baseVersion
  // is otherwise valid, since "this body is about to become mostly-empty" is the more actionable thing to
  // tell the caller. `current`/`currentLength`/`proposedLength` mirror the baseVersion conflict path's own
  // "return the current record so the caller can reconcile" contract (card's own DoD-3) — that's what made
  // the original manager's recovery possible, and it costs nothing to reuse here.
  if (patch.body !== undefined && !allowTruncate) {
    const currentLength = owned.body.length;
    const proposedLength = patch.body.length;
    if (currentLength >= MIN_SUBSTANTIAL_BODY_CHARS && proposedLength < currentLength * MAX_SURVIVING_FRACTION) {
      return {
        error: `this write would replace a ${currentLength}-character body with a ${proposedLength}-character one — ` +
          `that discards the large majority of it, which is usually a mistake (a one-line note pasted into ` +
          `\`body\` instead of \`title\`, or a partial edit meant to be additive). \`body\` is a full replace with ` +
          `no undo. If this is genuinely intentional, retry with allowTruncate:true.`,
        truncation: true,
        current: owned,
        currentLength,
        proposedLength,
      };
    }
  }
  // Optimistic-concurrency gate (card d0978321): a title/body write is the ONLY thing gated — a
  // column/priority/held/deferred/repoKey/deferredUntilTaskId-only patch (the common board-repair case)
  // still needs no baseVersion at all, unaffected by anything below. `patch` (not `dbPatch`) is checked:
  // `heldByPatch` never adds title/body, so the two are equivalent here, but `patch` is the caller's own
  // intent, which is what this gate is actually about.
  const touchesContent = patch.title !== undefined || patch.body !== undefined;
  let updated: Task;
  // Row write + planned structure in ONE transaction (card 3df86c87): a rejected (conflict) row write applies
  // no structure, and a throw rolls both back. Card f5292cf9: the deferral-edges release (when forced) joins
  // the SAME transaction, and ONLY after the row write is confirmed to have actually landed (never on a
  // conflict/notFound result) — a rejected title/body write must leave the edges untouched too.
  const written = db.runInTransaction(() => {
    if (touchesContent) {
      const r = db.updateTaskChecked(owned.id, dbPatch, baseVersion);
      if (r.ok) {
        if (releaseDeferralEdgesAsHistory) db.releaseDeferralEdges(owned.id);
        if (plan) applyTaskPlan(db, projectId, owned.id, plan);
      }
      return r;
    }
    if (releaseDeferralEdgesAsHistory) db.releaseDeferralEdges(owned.id);
    db.updateTask(owned.id, dbPatch);
    if (plan) applyTaskPlan(db, projectId, owned.id, plan);
    return null;
  });
  if (touchesContent) {
    const result = written!;
    if (!result.ok) {
      if ("notFound" in result) return { error: "task not found (deleted concurrently)" };
      // Code Review Minor A (dffd5534): an `appendBody` caller never supplies `baseVersion` — it's
      // computed from a fresh re-read above (`:982`) and overwritten internally on every call — so the
      // generic "retry with baseVersion, merging into the current body" advice is inert for it, and
      // "merging into the current body" steers straight at the full-replace `body` write this feature
      // exists to eliminate. A bare retry of the identical `appendBody` call re-reads the body itself and
      // simply succeeds.
      if (appendBody !== undefined) {
        return {
          error: "this task's body changed since the append was composed — retry the same appendBody call " +
            "unchanged; it re-reads the current body and version itself, so there is nothing to merge",
          conflict: true,
          current: result.current,
        };
      }
      // Card fe4a9a17: this 409 is a bare `baseVersion !== current.version` comparison — there is no
      // separate "did you read it" tracker to blame, so state which of the two actual causes fired
      // instead of a generic message that reads as if one exists. `baseVersion === undefined` is by far
      // the more common real cause (a caller that forgot the param entirely, not a genuine race) and is
      // mechanically distinguishable from a real stale value — always tell them apart.
      if (baseVersion === undefined) {
        return {
          error: "this write omitted baseVersion, which is REQUIRED on every title/body write — there is " +
            "no separate read-tracking; this check is a plain comparison against the task's current " +
            "`version`. Pass the version you last read (tasks_get/tasks_list/a prior tasks_update " +
            "response) as baseVersion and retry — if it matches `current.version` below, nobody has " +
            "actually changed this task since you read it; you just omitted the param.",
          conflict: true,
          current: result.current,
        };
      }
      return {
        error: `this task's title/body changed since baseVersion ${baseVersion} was read (current version ` +
          `is ${result.current.version}) — re-read it (tasks_get) and retry with the current version as ` +
          "baseVersion, merging your change into the current body. If `current` below is byte-identical to " +
          "what you already read, nobody actually wrote it in between — you likely retried with a stale " +
          "baseVersion rather than a freshly re-read one.",
        conflict: true,
        current: result.current,
      };
    }
    updated = result.task;
  } else {
    // Card 363f5c2d (M6): re-read post-write rather than overlaying `dbPatch` onto the pre-write `owned`
    // snapshot — a field-only caller patch (e.g. {deferred:false}) can still carry a server-computed
    // `body`/version-bumping write underneath it (the reason-fold above), which a manual overlay would
    // silently miss. See rereadAfterPersist's own doc — the same helper the auto-release read paths
    // (listProjectTasks/getProjectTask) use.
    updated = rereadAfterPersist(db, owned.id, { ...owned, ...dbPatch, updatedAt: new Date().toISOString() });
  }
  if (plan) updated = { ...updated, parentId: db.getTask(owned.id)?.parentId ?? null };
  // Card f5292cf9: in the touchesContent branch, `result.task` above was read by `updateTaskChecked`'s OWN
  // internal re-fetch — which runs BEFORE the `db.releaseDeferralEdges` call this function makes right
  // after, inside the same transaction — so it can still carry the PRE-release `deferredUntilTaskId`. A
  // second fresh read here (same shape as the `plan` fixup just above) closes that; harmless/idempotent in
  // the non-touchesContent branch, which already reflects the release via `rereadAfterPersist`.
  if (releaseDeferralEdgesAsHistory) updated = { ...updated, deferredUntilTaskId: db.getTask(owned.id)?.deferredUntilTaskId ?? null };
  // Audit trail: a real clear just went through. Only reachable here for an AGENT-set hold — a
  // human-set hold already returned above, so this fires on the DoD's "agent-set-then-agent-clear"
  // path, never on a refused clear.
  if (patch.held === false && owned.held === true) {
    db.appendEvent({
      id: randomUUID(), ts: new Date().toISOString(),
      managerSessionId: actor?.sessionId ?? "", taskId: owned.id, kind: "task_held_cleared",
      detail: { clearedBy: "agent", previousHeldBy: owned.heldBy ?? null },
    });
  }
  // A patch that doesn't touch `body` doesn't need it echoed back — trim to the small fields. A patch
  // that DOES pass `body` returns the full task (the caller is intentionally editing it and wants to
  // see the result).
  if (patch.body === undefined || (appendBody !== undefined && ackOnlyForAppend === true)) {
    const { id, title, columnKey, priority, position, held, deferred, heldBy, heldRequestId, repoKey, deferredUntilTaskId, deferredAt, deferredReason, deferredUntilEvent, updatedAt, version } = updated;
    const ack: TaskUpdateAck & { pendingRequestWarning?: PendingRequestWarning[] } = {
      id, title, columnKey, priority, position, held, deferred, heldBy, heldRequestId, repoKey, deferredUntilTaskId, deferredAt, deferredReason, deferredUntilEvent, updatedAt, version, changed: [...Object.keys(patch), ...structureKeys],
    };
    if (pendingRequestWarning) ack.pendingRequestWarning = pendingRequestWarning;
    return ack;
  }
  return pendingRequestWarning ? { ...updated, pendingRequestWarning } : updated;
}

/**
 * Reassign a MISFILED card from one project's board to another (`board_relocate`'s backing op, card
 * bfa25ea5) — the one cross-project move {@link updateProjectTask} cannot do (its patch type has no
 * `projectId`, and `db.updateTask` never writes that column). Resolves `taskId` GLOBALLY (`db.getTask`,
 * unscoped — the caller already knows the source project from that same read) and validates `toProject`
 * names a real project. Lands the card in the SAME `columnKey` on the destination board if that column
 * exists there, else falls back to the destination's first/landing column (`columnKeyForRole`'s
 * `defaultLanding` role IS "the first column" — mirrors `createProjectTask`'s own landing-column
 * fallback) — never orphans the card onto a non-existent key, mirroring `updateProjectTask`'s
 * column-validation discipline. Assigns a fresh `position` (mirrors `createProjectTask`'s own
 * `Date.now()` convention for "a card landing fresh on a board"). Single atomic `db.relocateTask` write
 * (project_id + column_key + position together).
 */
export function relocateProjectTask(db: Db, taskId: string, toProject: string): Task | { error: string } {
  const task = db.getTask(taskId);
  if (!task) return { error: `no task "${taskId}"` };
  const destProject = db.getProject(toProject);
  if (!destProject) return { error: `no project "${toProject}"` };
  const destCols = resolveConfig(destProject.config).kanbanColumns;
  const columnKey = destCols.some((c) => c.key === task.columnKey)
    ? task.columnKey
    : (columnKeyForRole(destCols, "defaultLanding") ?? destCols[0]?.key ?? task.columnKey);
  const position = Date.now();
  db.relocateTask(taskId, { projectId: toProject, columnKey, position });
  return { ...task, projectId: toProject, columnKey, position, updatedAt: new Date().toISOString() };
}
