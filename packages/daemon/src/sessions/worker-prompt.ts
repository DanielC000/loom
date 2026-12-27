import type { Project, RepoRegistryEntry } from "@loom/shared";
import type { ResolvedRepo } from "../projects/resolve-repo.js";
import type { NotOnDisk } from "../git/review-sparse.js";
import { nulPathLabel, type ReusedDirtyWorktreeInfo, type DiscardedOnRecutInfo, type StaleBaseInfo } from "../git/worktrees.js";
import { handMerge, INTENT_TO_ADD_FACT, LINK_CHECK_FACT } from "../git/forward-preflight.js";
import { recutCopiesText, type RecutCopies } from "../git/recut-copy.js";
import { MOVE_HOW, SHELL_NAME_FACT } from "../git/shell-name.js";
import { inProgressOpName, inProgressOpRemedy, type InProgressGitOp } from "../git/in-progress-op.js";

/**
 * What a REVIEW-ONLY spawn (card 47bbdc3f) needs mechanically injected into its kickoff — the
 * server-resolved branch + tip sha this worker's OWN branch was cut FROM, so a manager never hand-types
 * the reviewed branch name again (the bug that let a mistyped branch review the wrong card). Present ONLY
 * when `worker_spawn` was called with `reviewOfWorkerSessionId`/`reviewOfTaskId`; every other spawn omits
 * it and its prompt is byte-identical to before this existed.
 */
export interface ReviewOfInfo {
  /** The reviewed branch name (e.g. `loom/abc123`). */
  branch: string;
  /** That branch's tip commit sha AT SPAWN TIME — a pinned snapshot, not a live pointer (see the block's
   *  own text: the worker is told explicitly that a later push to the reviewed branch is NOT reflected). */
  headSha: string;
  /** Set when the worktree was cut without some tracked files (the repo's `reviewWorktreeExclude`). */
  notOnDisk?: { patterns: string[]; leftOut: number | null; kept: number };
  /** For the manager: that cut was asked for and failed, so the worktree holds the full tree. */
  fullTreeWarning?: string;
}

const NOT_SEEN_BY_RUNS = "A build or test run here does not see them either; `run_gate` puts them back first.";
/** How many of the folder's own pattern lines a kickoff names. */
const MAX_PATTERNS_SHOWN = 20;

/** A text a worker could have written (a pattern line, an error naming a path): one line, shortened, no live frame. */
const workerText = (s: string): string => nulPathLabel(s).replace(/`/g, "'");

/**
 * The reviewer's notice about files that are not on disk.
 * @decision f6e67afa — never cut a review worktree sparse without saying so in the reviewer's own kickoff.
 */
function notOnDiskText(n: NonNullable<ReviewOfInfo["notOnDisk"]>): string {
  return `\n\n**⚠ Not every tracked file is on disk here.** This worktree was cut without what matches ${n.patterns.map((p) => `\`${p}\``).join(", ")}: ` +
    `${n.leftOut ?? "an uncounted number of"} tracked file(s) are missing from the folder but ARE part of the commit. Every file the reviewed branch adds or changes is on disk. ` +
    `${NOT_SEEN_BY_RUNS} ` +
    "Read any other one with `git show HEAD:<path>`; `git ls-files -v` marks the missing ones with `S`. Searching the folder does not see them " +
    "(`git grep <text> HEAD` does). Never conclude that a file does not exist because it is not on disk.";
}

/** The same notice for an EXISTING folder, from what the folder itself answered. */
function lackingText(n: NotOnDisk): string {
  const read = "Read one with `git show HEAD:<path>`, search them with `git grep <text> HEAD` (searching the folder does not see them), " +
    "and `git ls-files -v` marks the missing ones with `S`. Never conclude that a file does not exist because it is not on disk.";
  // A short text of its own: the reason is written for a person, and cut it loses its warnings.
  const ended = n.state === "unknown" && n.unfinished === "may" ? "may not have finished" : "did not finish";
  const alsoCut = n.state === "unknown" && n.unfinished ? ` An earlier restore of the full tree ${ended}, so files on disk may be CUT OFF.` : "";
  if (n.state === "unknown" && n.kind === "unfinished") {
    return "\n\n**⚠ An earlier restore of the full tree did not finish, so files on disk may be CUT OFF:** `git status` names them. " +
      "Report this to your manager before you run a check.";
  }
  if (n.state === "unknown" && n.kind === "no-answer") {
    return "\n\n**⚠ git did not answer about this folder, so nothing is known and tracked files may be missing:** " +
      "ask your manager for another try before you run a check." + alsoCut;
  }
  if (n.state === "unknown") {
    return "\n\n**⚠ Tracked files may be missing from this folder, or its git data is mixed up.** Run no check here and no git command " +
      "that writes: report this to your manager first." + alsoCut;
  }
  const more = n.patterns.length - MAX_PATTERNS_SHOWN;
  const shown = n.patterns.slice(0, MAX_PATTERNS_SHOWN).map((p) => `\`${workerText(p)}\``).join(", ") + (more > 0 ? ` (+${more} more)` : "");
  const left = n.patterns.length > 0 ? ` (left out: ${shown})` : "";
  return `\n\n**⚠ Not every tracked file is on disk here:** ${n.count} tracked file(s) are missing from the folder${left} but ARE part of the commit. ` +
    `${NOT_SEEN_BY_RUNS} ${read}` +
    (n.unfinished ? " An earlier restore of the full tree did not finish, so files that ARE on disk may be cut off; `git status` names them." : "");
}

/**
 * What a worker needs to know about a MULTI-REPO project's writable registry (multi-repo epic 49136451,
 * phase 3). Supplied ONLY when the project actually has a registry — a single-repo project passes
 * `undefined` and the whole block is omitted, so its prompt is byte-identical to before this existed.
 *
 * `targetKey` is the repo THIS worker's worktree was cut from: `null` = the project's primary repo, same
 * convention as `Task.repoKey`/`Session.repoKey`. It is deliberately the SESSION's stamped key, not the
 * task's current one — a manager may retarget the card after the worktree already exists, and the
 * worktree is physically rooted in the repo it was cut from (see `Session.repoKey`'s own doc).
 *
 * `targetGateCommand` is that repo's OWN gate. `undefined` genuinely means "this repo has no gate
 * configured" and does NOT fall back to the project-level command — a gate that exits 0 for an
 * unrelated reason would report a FALSE green on code it never tested.
 *
 * @decision 22629cb2 — `targetNoGateByDesign` true (with `targetGateCommand` unset) means the missing
 * gate is DELIBERATE, not an oversight, so the composed block says so instead of reading like an
 * unverified accident.
 */
export interface WorkerRepoContext {
  targetKey: string | null;
  targetPath: string;
  targetGateCommand?: string;
  targetNoGateByDesign: boolean;
  registry: RepoRegistryEntry[];
}

/**
 * Build the {@link WorkerRepoContext} for a worker spawn from an ALREADY-RESOLVED repo — returns
 * `undefined` (⇒ no block at all) for a project with no registry, which is the single-repo case and must
 * stay byte-identical.
 *
 * Takes a {@link ResolvedRepo} rather than a raw key on purpose: resolution is the caller's job because
 * WHICH key to resolve differs by call site and getting it wrong is the bug this epic's phase 2 exists to
 * prevent. A fresh spawn resolves the TASK's key (it is about to stamp that onto the new session); a
 * recycle resolves the SESSION's own stamped key, because the worktree it is reusing is physically rooted
 * in whatever repo it was originally cut from. Handing this function a pre-resolved repo keeps that
 * decision visible at each call site instead of hiding it behind a shared default.
 */
export function buildWorkerRepoContext(
  project: Pick<Project, "repos">,
  resolved: ResolvedRepo,
): WorkerRepoContext | undefined {
  if (project.repos.length === 0) return undefined;
  return {
    targetKey: resolved.key === "primary" ? null : resolved.key,
    targetPath: resolved.path,
    targetGateCommand: resolved.gateCommand,
    targetNoGateByDesign: resolved.noGateByDesign,
    registry: project.repos,
  };
}

/**
 * Compose a WORKER session's opening from its agent BASE BRIEF + the dynamic part.
 *
 * @decision af902717 — a worker's agent `startupPrompt` (its standing doctrine brief) composes into
 * every opening, mirroring the manager path, instead of going unused as dead config in the orchestrated
 * flow.
 *
 * Order: a worktree LOCATION block FIRST, then the agent BASE BRIEF, then the dynamic part (kickoff /
 * handoff) — the location block names the worker's edit dir, the brief is the standing doctrine, the
 * dynamic part is the specific task to act on. An empty/whitespace brief ⇒ the block leads the dynamic
 * part ALONE. PURE + exported so the hermetic test can assert the composition.
 *
 * The location block mirrors `composeManagerStartupPrompt`'s shape and exists for the same class of bug:
 * without it, an absolute main-repo path elsewhere in a worker's context (e.g. an agent brief) can
 * out-prioritize the actual worktree cwd and the worker leaks edits into the main checkout. Present even
 * on an empty brief — this is the guard.
 *
 * `cwd` is OPTIONAL and backward-compatible: when it's falsy/omitted, the OLD output is returned verbatim
 * (no block) — so the pure-function callers/tests that pass only `(brief, dynamicPart)` stay byte-stable.
 *
 * `referenceRepos` (reference-repos epic Phase 3, "Interpretation A") is likewise OPTIONAL: an
 * undefined/empty list omits the block entirely, so every existing caller stays byte-identical. When
 * non-empty, it names each project-configured reference repo as a READ-ONLY target the worker may
 * inspect — never a cwd, worktree base, or commit/gate target (that stays `cwd` alone). Mirrors the
 * manager's block in `composeManagerStartupPrompt`.
 *
 * `reusedDirtyWorktree` (board card 2250836c) is likewise OPTIONAL: `undefined` omits the block entirely
 * (byte-identical to before this param existed — a fresh worktree or a clean reuse never sets it). When
 * present (this spawn REUSED a worktree retained from a prior hard-stopped/rejected-merge attempt, and it
 * still carries real leftover uncommitted work), a reconcile note is injected naming the leftover paths.
 *
 * @decision 2250836c — this is what removes the need for a manager to hand-instruct a
 * `git status; reconcile` note on every retry.
 *
 * `staleBase` (board card 5150fdc2, part 2) is likewise OPTIONAL: `undefined` omits the block entirely
 * (a fresh branch, a 0-ahead branch, or a stale branch that was auto-forwarded cleanly never sets it — see
 * `createWorktree`'s `resolveStaleBase`). When present, a forward-merge note is injected naming how many
 * commits behind main this branch's base is and what changed on main since.
 *
 * @decision 5150fdc2 — this is the fix for a re-spawn that used to silently keep building on its
 * ORIGINAL fork point forever, with no signal to the worker that main had moved on.
 *
 * `reviewOf` (card 47bbdc3f) is likewise OPTIONAL: `undefined` omits the block entirely (every
 * non-review spawn stays byte-identical). When present (this worker's OWN branch was cut from the tip
 * of a reviewed branch via `reviewOfWorkerSessionId`/`reviewOfTaskId` — see `spawnWorker`'s
 * `reviewForkFrom`), a block names that branch + sha so the manager never hand-types it again, and says
 * explicitly that this worktree's content already IS that reviewed branch's committed tip — ordinary
 * Read/Grep is correct by construction, no `git show`/diff gymnastics needed — while also flagging that
 * it's a PINNED SNAPSHOT (a later push to the reviewed branch is not reflected without a fresh spawn).
 *
 * `discardedOnRecut` (board card 13cc2300) is likewise OPTIONAL, and deliberately the LAST parameter
 * (appended rather than inserted earlier) so every existing positional call site — including every test
 * that composes this prompt without it — stays byte-identical: `undefined` omits the block entirely (a
 * fresh worktree, a reattached-branch-only worktree, a reused worktree that was already clean, or a
 * >0-ahead recovery branch that was never recut never sets it). When present, a DISTINCT block from
 * `dirtyBlock` below fires: `reusedDirtyWorktree` means "this survived and needs reconciling before you
 * build on it"; this one means the OPPOSITE — prior tracked edits on this reused worktree were ALREADY
 * DESTROYED by Loom's own pre-spawn re-cut (a 0-ahead branch's hard reset onto the mainline,
 * fired before this worker was ever spawned), so there is nothing left in the tree to reconcile.
 *
 * @decision 13cc2300 — the block exists purely so a worker whose task looks under-progressed knows WHY,
 * instead of silently assuming no prior attempt happened.
 */
export function composeWorkerStartupPrompt(
  brief: string | undefined,
  dynamicPart: string,
  cwd?: string,
  referenceRepos?: string[],
  reusedDirtyWorktree?: ReusedDirtyWorktreeInfo,
  staleBase?: StaleBaseInfo,
  repoContext?: WorkerRepoContext,
  reviewOf?: ReviewOfInfo,
  discardedOnRecut?: DiscardedOnRecutInfo,
  // Card 5eace211, deliberately the LAST parameter (appended, like `discardedOnRecut` above) so every
  // existing positional call site stays byte-identical: `undefined` omits the line entirely (a project
  // with no resolvable id, or a test composing this prompt without it, never sets it).
  projectWorkDir?: string,
  // Appended last for the same reason: a git operation open (or unreadable) in the reused worktree (`WorktreeInfo.inProgress`).
  inProgress?: InProgressGitOp,
  // `WorktreeInfo.recutBlocked`: a 0-ahead branch that is not behind main was left un-reset.
  recutBlocked?: { why: string; remedy: string },
  // `WorktreeInfo.unprotected`: its steps replace every other remedy and command word in this prompt.
  unprotected?: { forWorker: string; safeOnly: boolean },
  // `WorktreeInfo.recutCopies`: Loom's copies of edits this card's re-cuts discarded.
  recutCopies?: RecutCopies,
  // What an existing folder lacks (`readNotOnDisk`); omitted when nothing.
  notOnDisk?: NotOnDisk,
): string {
  const base = brief?.trim();
  const body = base ? `${base}\n\n---\n\n${dynamicPart}` : dynamicPart;
  const location = cwd?.trim();
  if (!location) return body;
  const workDirLine = projectWorkDir?.trim()
    ? `\n- Project work dir (shared, survives the session; \`$LOOM_PROJECT_WORK_DIR\`): \`${projectWorkDir.trim()}\``
    : "";
  const block =
    "## Worktree\n" +
    `- Edit only here (your cwd, on your assigned branch; never the main checkout): \`${location}\`${workDirLine}\n` +
    "A main-repo path named elsewhere in your context is reference only.";
  const refs = referenceRepos?.filter((r) => r.trim());
  const refBlock = refs && refs.length > 0
    ? "\n\n**Also referenced (read-only, not your cwd):**\n" +
      refs.map((r) => `- \`${r}\``).join("\n") +
      "\n\nRead these freely, but never commit there (no worktree, branch or gate). If the task needs a " +
      "change in one, escalate it up."
    : "";
  // Multi-repo epic 49136451, phase 3. Emitted whenever the project HAS a registry — including when this
  // task targets the primary repo, because a worker on the primary of a multi-repo project still needs to
  // know the other repos exist and are not its own (that is exactly the worker who would otherwise wander
  // into one). Omitted entirely for a project with no registry.
  const repoBlock = repoContext
    ? (() => {
        const targetLabel = repoContext.targetKey ?? "primary";
        const others = repoContext.registry.filter((r) => r.key !== repoContext.targetKey);
        const otherLines = [
          ...(repoContext.targetKey === null ? [] : [`- \`primary\` — the project's primary repo`]),
          ...others.map((r) => `- \`${r.key}\` — \`${r.path}\``),
        ];
        return (
          `\n\n**This task targets the \`${targetLabel}\` repo** (\`${repoContext.targetPath}\`) — the worktree above was ` +
          "cut FROM that repo, and your branch, your gate and your merge all land there.\n\n" +
          (repoContext.targetGateCommand
            ? `Your \`run_gate\` self-check and the merge gate both run THIS repo's own gate command (\`${repoContext.targetGateCommand}\`).`
            : repoContext.targetNoGateByDesign
              ? "This repo has NO gate command configured — **deliberately** (`noGateByDesign`): no buildable " +
                "DoD check exists, so a merge here gets no unverified warning. Still test by hand where it " +
                "makes sense, and say plainly in your report what you checked."
              : "This repo has NO gate command configured, so a merge here is reported as **unverified** (it " +
                "never falls back to another repo's gate). Test by hand, and say plainly in your report what " +
                "you ran and what is unverified.") +
          (otherLines.length > 0
            ? "\n\n**Other repos registered on this project (NOT yours for this task):**\n" + otherLines.join("\n")
            : "") +
          "\n\n**One task = one repo.** You never choose or change which repo a task targets — that is your " +
          "manager's dispatch decision. If your task turns out to need a change in another registered repo, " +
          "that is a SEPARATE card: report it up via `worker_report` and let your manager sequence a sibling " +
          "task there. Do not edit or commit in another repo's working tree from here."
        );
      })()
    : "";
  const dirtyBlock = reusedDirtyWorktree
    ? "\n\n**⚠ Reused worktree — reconcile before you start:** reused from a prior hard-stopped (or " +
      `rejected-merge) attempt, with uncommitted changes (\`git status\`):\n\n\`\`\`\n${reusedDirtyWorktree.statusSummary}\n\`\`\`\n` +
      (reusedDirtyWorktree.truncated ? `\n(${reusedDirtyWorktree.fileCount} paths total — showing the first ones. MORE are not shown: act only on a name you have read in full.)\n` : "") +
      // @decision 6e50f704 — never offer a whole-tree discard: through a link it writes or deletes outside the
      // worktree. When the reuse was blocked, the block below gives the only advice.
      (unprotected
        ? "\nLeave these as they are; the only things to do here are said below."
        : inProgress
        // @decision fba7a773 — never suggest reverting/cleaning while an operation is open or unreadable: these may be its resolutions.
        ? "\nThese changes may belong to the git operation described below. Do not revert or clean them; finish it first."
        : recutBlocked || staleBase?.notForwarded
          ? "\nLoom left this worktree as it was; why, and the only thing to do about it, is said below. Leave every other change listed here as it is until that is settled."
          : reusedDirtyWorktree.advice
            ? `\nSettle it before any new edits. ${reusedDirtyWorktree.advice}`
            : "\nBefore any new edits, settle it: commit by name what is good, and undo or delete the rest file by file, " +
              "by name, never all at once. Write `git --literal-pathspecs` and put `--` before a name, so it is not read as a " +
              `pattern or an option. ${SHELL_NAME_FACT} ${INTENT_TO_ADD_FACT} ${LINK_CHECK_FACT} ${MOVE_HOW}`)
    : "";
  // Board card 13cc2300 — the OPPOSITE fact from dirtyBlock above: dirtyBlock says "this survived, go
  // reconcile it"; this says "this did NOT survive — Loom's own pre-spawn re-cut already destroyed it,
  // there is nothing left in the tree to reconcile." The two are mutually exclusive in practice (a
  // 0-ahead branch is either recut — possibly discarding work — or left alone as a >0-ahead recovery
  // branch that dirtyBlock covers instead), but each reads its OWN info object, so nothing here assumes
  // that exclusivity.
  const discardedBlock = discardedOnRecut
    ? "\n\n**ℹ️ Reused worktree — prior tracked work was DISCARDED, not left for you to reconcile:** reused " +
      "from a prior hard-stopped (or rejected-merge) attempt, but its branch had 0 commits ahead of the " +
      "mainline, so Loom re-cut it onto the mainline tip BEFORE you were spawned (a hard reset), " +
      `discarding these tracked edits (nothing here to finish or revert):\n\n\`\`\`\n${discardedOnRecut.statusSummary}\n\`\`\`\n` +
      (discardedOnRecut.truncated ? `\n(${discardedOnRecut.fileCount} paths total — showing the first ones)\n` : "") +
      "\nThe worktree starts clean. If the task looks like it should already have progress, those edits may be why. " +
      `${recutCopiesText(recutCopies, discardedOnRecut.copy)} Say in your report what you took from it.`
    : recutCopies
    ? `\n\n**ℹ️ Saved copies of uncommitted edits:** ${recutCopiesText(recutCopies)}`
    : "";
  const opBlock = inProgress
    ? `\n\n**⚠ Your worktree has ${inProgressOpName(inProgress)}:** Loom did not ` +
      `touch it (no re-cut, no merge-forward). ` +
      (unprotected ? "What to do is said above, and only that." : inProgressOpRemedy(inProgress))
    : "";
  const behind = staleBase
    ? `your branch is ${staleBase.behindBy} commit(s) behind the mainline tip (forked at \`${staleBase.baseSha}\`)`
    : "";
  const whyNot = staleBase?.notForwarded && !unprotected
    ?`\n\n**Loom did not merge it for you** because ${staleBase.notForwarded.why}. ${staleBase.notForwarded.remedy} Do that BEFORE merging.`
    : "";
  const staleBlock = staleBase
    ? (unprotected?.safeOnly
        ?`\n\n**⚠ Stale branch base:** ${behind}. Loom did not merge it, and you must not either (see above).`
        : inProgress
        ? `\n\n**⚠ Stale branch base:** ${behind}. Once the git operation above is settled, merge the mainline ` +
          `forward before further edits, with exactly ${handMerge(staleBase.mainSha)}.`
        : `\n\n**⚠ Stale branch base — merge the mainline forward before building:** ${behind}. ` +
          `Merge it BEFORE editing, with exactly ${handMerge(staleBase.mainSha)}. A stale base risks silently reverting or ` +
          "conflicting with work that landed since.") +
      whyNot +
      (staleBase.changedFiles.length > 0
        ? "\n\nFiles changed on the mainline since this branch's fork point:\n\n```\n" +
          `${staleBase.changedFiles.join("\n")}\n\`\`\`\n` +
          (staleBase.truncated ? `\n(showing the first ${staleBase.changedFiles.length} — more files changed)\n` : "")
        : "")
    : "";
  const reviewBlock = reviewOf
    ? "\n\n**🧐 This is a REVIEW spawn — your worktree already IS the reviewed content:** your branch was " +
      `cut from the TIP of \`${reviewOf.branch}\` at commit \`${reviewOf.headSha}\`, not from the mainline. ` +
      "Ordinary `Read`/`Grep` already shows the reviewed code; no `git show <branch>:<path>` needed. It is " +
      "a PINNED SNAPSHOT from spawn time: later pushes to that branch are not reflected — say so in your " +
      "report if timing matters, and ask for a fresh review spawn for the latest tip." +
      (reviewOf.notOnDisk ? notOnDiskText(reviewOf.notOnDisk) : "")
    : "";
  const safeBlock = unprotected ? `\n\n**⚠ Before anything else in this worktree:** ${unprotected.forWorker}` : "";
  const recutBlock = recutBlocked && !unprotected
    ?`\n\n**⚠ Loom did not reset this worktree** because ${recutBlocked.why}. ${recutBlocked.remedy}`
    : "";
  return `${block}${refBlock}${repoBlock}${dirtyBlock}${discardedBlock}${safeBlock}${recutBlock}${opBlock}${staleBlock}${reviewBlock}${notOnDisk ? lackingText(notOnDisk) : ""}\n\n${body}`;
}
