import type { Project, Task } from "@loom/shared";
import { resolveConfig } from "@loom/shared";
import { defaultTrustedMainRoot } from "../git/bounded.js";

/**
 * The daemon-known main root a session's `~/.claude.json` canonical key may resolve to: the project's repo
 * for the session's OWN `repoKey` (never just the primary), mapped through `defaultTrustedMainRoot` (a
 * subdir-bound repo goes via its durable pin, never verbatim). `undefined` (unknown session/project,
 * removed repoKey, any throw) => the caller fails closed to the plain key.
 *
 * @decision 84337c29 — this is the ONLY source of `trustedMainRoot` for a spawn; wired at `createPty`.
 */
export function trustedMainRootForSession(
  db: { getSession(id: string): { projectId: string; repoKey?: string | null } | undefined | null; getProject(id: string): Project | undefined | null },
  sessionId: string,
): string | undefined {
  try {
    const sess = db.getSession(sessionId);
    const project = sess ? db.getProject(sess.projectId) : undefined;
    if (!sess || !project) return undefined;
    return defaultTrustedMainRoot(resolveRepoByKey(project, sess.repoKey ?? null).path);
  } catch { return undefined; }
}

/**
 * The `{key, path, gateCommand}` triple every repo-scoped operation should resolve through — the ONE
 * resolver every repoPath-shaped role is meant to route through, per the multi-repo epic (49136451).
 * Phase 1 wires only the mechanical read-only callers (ship-state, spawn-time advisory); the worker
 * worktree cut / gate execution / merge / squash callsites stay on `project.repoPath` directly until
 * phase 2 threads them through here too.
 */
export interface ResolvedRepo {
  key: string;
  path: string;
  gateCommand: string | undefined;
  /**
   * Card bd9a483b: this repo's OWN `ungatedLandingCheckCommand` — resolved EXACTLY like `gateCommand`
   * above (primary reads the project-level `orchestration.ungatedLandingCheckCommand`; a registry entry
   * reads its OWN field verbatim, never falling back to the project-level value). `undefined` means this
   * repo runs no safety-net check on an interval-skipped landing.
   */
  ungatedLandingCheckCommand: string | undefined;
  /** What a review worktree of this repo is cut without; resolved like `gateCommand`, [] = the full tree. */
  reviewWorktreeExclude: string[];
  /**
   * Per-entry no-build-gate declaration (card 22629cb2), resolved from the registry entry's own
   * `RepoRegistryEntry.noGateByDesign` — see that field's doc for the two-flag (project vs. entry)
   * independence. Always `false` for the primary repo: the primary is governed ONLY by
   * `Project.noGateByDesign`, never by this field (there is no registry entry for it to read from).
   */
  noGateByDesign: boolean;
  /**
   * Card d9332365/3e92e23b: the project's resolved `orchestration.commitTrailers`/`commitLogBody` —
   * UNLIKE `gateCommand`/`ungatedLandingCheckCommand` above, there is no registry-entry-level override
   * for either (no per-repo toolchain-divergence reasoning applies to a provenance/audit-trail toggle),
   * so every resolved repo (primary and registry alike) carries the SAME project-level resolved value.
   * Exposed here so the merge path (sibling cards 9a5d040c/5933734e) can read it off the one `ResolvedRepo`
   * it already resolves per repo key, without a separate `resolveConfig` call.
   */
  commitTrailers: "on" | "off";
  commitLogBody: "on" | "off";
}

/**
 * Thrown by {@link resolveRepo} when `task.repoKey` names a key that is no longer in the project's
 * `repos` registry (e.g. a human removed the entry after the task was written — write-time validation
 * at task-create/update can't prevent a LATER registry edit). Callers on a read path that must stay
 * available even for a stale card (`tasks_get`/`tasks_list`) should catch this and degrade to the
 * primary repo rather than propagate — see `mcp/tasks.ts` `resolveMergedInfo`.
 */
export class UnknownRepoKeyError extends Error {
  constructor(public readonly repoKey: string, public readonly projectId: string) {
    super(`repoKey "${repoKey}" does not name a registered repo on project ${projectId}`);
    this.name = "UnknownRepoKeyError";
  }
}

/**
 * Resolve which repo a raw `repoKey` (or no key at all) names: the matching `project.repos` entry, else
 * the project's PRIMARY repo (`repoPath` + the project-level resolved `orchestration.gateCommand`).
 * `repoKey` omitted, `null`, or `"primary"` always resolves to primary — the byte-identical path every
 * existing single-repo project takes today, unchanged.
 *
 * A registry hit returns the ENTRY'S OWN `gateCommand` verbatim (possibly `undefined`) — deliberately
 * NOT falling back to the project-level gate (see `RepoRegistryEntry`'s doc: different repos need
 * different toolchains, and inheriting an unrelated command risks a false-green "pass" on a repo it
 * never actually tested). An `undefined` gateCommand here is meant to flow into the SAME "unverified: no
 * gateCommand" merge warning a gateless project gets today, not be silently treated as "no gate needed".
 *
 * Throws {@link UnknownRepoKeyError} if `repoKey` is set but names no entry in the CURRENT registry
 * (stale data — the entry existed at write time but was later removed). Callers on a must-stay-available
 * read path should catch this explicitly; write/spawn paths should let it propagate as a real error.
 *
 * multi-repo epic (49136451) phase 2, Code Review Minor 3: this is the STRUCTURAL primitive every
 * SESSION-scoped call site (confirmWorkerMerge, runWorkerGate, the worker_report precheck, the
 * worker_merge diff/review, boot-reconcile, the diff REST route) must call — with the session's OWN
 * stamped `repoKey`, never a fresh `task.repoKey` read (see `Session.repoKey`'s doc for why: the worktree
 * is physically rooted in whatever repo it was CUT from, and a task's repoKey can be retargeted after
 * that). `resolveRepo(project, task)` below is a thin `Pick<Task,"repoKey">`-shaped convenience ONLY for
 * genuinely CARD-scoped reads (ship-state, spawn-time) — and because `Task` and `Session` are
 * STRUCTURALLY interchangeable there (both merely need a `repoKey` field), a session-scoped call site
 * calling `resolveRepo(project, someTask)` by mistake would type-check, pass every existing test, and
 * silently reintroduce the exact divergence bug this phase exists to close. Calling `resolveRepoByKey`
 * directly with the session's own `repoKey` string makes that mistake impossible to typo into: there is
 * no task-shaped object to accidentally hand it.
 */
export function resolveRepoByKey(project: Project, repoKey: string | null | undefined): ResolvedRepo {
  // Card d9332365/3e92e23b: resolved once here (not inside either branch) since commitTrailers/
  // commitLogBody carry no per-entry override — both branches read the SAME project-level resolved value.
  const resolvedOrch = resolveConfig(project.config).orchestration;
  if (repoKey === undefined || repoKey === null || repoKey === "primary") {
    return {
      key: "primary",
      path: project.repoPath,
      gateCommand: resolvedOrch.gateCommand || undefined,
      ungatedLandingCheckCommand: resolvedOrch.ungatedLandingCheckCommand || undefined,
      reviewWorktreeExclude: resolvedOrch.reviewWorktreeExclude,
      noGateByDesign: false,
      commitTrailers: resolvedOrch.commitTrailers,
      commitLogBody: resolvedOrch.commitLogBody,
    };
  }
  const entry = project.repos.find((r) => r.key === repoKey);
  if (!entry) throw new UnknownRepoKeyError(repoKey, project.id);
  return {
    key: entry.key,
    path: entry.path,
    gateCommand: entry.gateCommand,
    ungatedLandingCheckCommand: entry.ungatedLandingCheckCommand,
    reviewWorktreeExclude: entry.reviewWorktreeExclude ?? [],
    noGateByDesign: !!entry.noGateByDesign,
    commitTrailers: resolvedOrch.commitTrailers,
    commitLogBody: resolvedOrch.commitLogBody,
  };
}

/**
 * Card-scoped convenience over {@link resolveRepoByKey} — resolve which repo a TASK (or a
 * taskless/general project operation) targets, by its `repoKey` field. Reserve this form for reads that
 * are genuinely about the CARD, not a specific worker's already-cut worktree: ship-state
 * (`mcp/tasks.ts`'s `resolveMergedInfo`) and the spawn-time decision of which repo to cut a NEW worktree
 * from (`spawnWorker`, which resolves the task's CURRENT repoKey precisely because it's about to stamp
 * that resolution onto the fresh session). Every session-scoped call site should call
 * {@link resolveRepoByKey} directly instead — see that function's doc.
 */
export function resolveRepo(project: Project, task?: Pick<Task, "repoKey"> | null): ResolvedRepo {
  return resolveRepoByKey(project, task?.repoKey);
}
