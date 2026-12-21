import fs from "node:fs";
import { defaultTrustedMainRoot, recordWorktreeIdentity, type WorktreeIdentityStore } from "./bounded.js";

/**
 * Boot backfill of worktree identity records for worktrees cut before the table existed (card 65d35189).
 *
 * @decision 65d35189 — TOFU, named plainly: a worktree tampered with before its first record is trusted as
 * found. A worktree is recorded ONLY when the full commondir-trust walk passes for it right now; one that
 * fails gets no record (today's behaviour) and a log line. An existing record is never overwritten here.
 */
export interface WorktreeIdentityBackfillDeps {
  rows: ReadonlyArray<{ worktreePath: string; projectId: string; repoKey: string | null }>;
  /** The registered repo path for (project, repoKey), or undefined when unknown (the row is then skipped). */
  repoPathFor: (projectId: string, repoKey: string | null) => string | undefined;
  store: WorktreeIdentityStore;
  log?: (line: string) => void;
}

export function backfillWorktreeIdentities(deps: WorktreeIdentityBackfillDeps): { recorded: number; kept: number; refused: number; skipped: number } {
  const log = deps.log ?? ((l: string) => console.log(l));
  const out = { recorded: 0, kept: 0, refused: 0, skipped: 0 };
  const seen = new Set<string>();
  for (const row of deps.rows) {
    if (seen.has(row.worktreePath)) continue;
    seen.add(row.worktreePath);
    const repoPath = deps.repoPathFor(row.projectId, row.repoKey);
    if (repoPath === undefined || !fs.existsSync(row.worktreePath)) { out.skipped++; continue; }
    const r = recordWorktreeIdentity(row.worktreePath, defaultTrustedMainRoot(repoPath), "boot-backfill", deps.store);
    if (r.recorded) { out.recorded++; continue; }
    if (r.reason.startsWith("a record already exists")) { out.kept++; continue; }
    out.refused++;
    log(`[boot] worktree-identity: no record for ${JSON.stringify(row.worktreePath)} (the trust walk does not pass: ${JSON.stringify(r.reason.split("\n")[0]!.slice(0, 200))})`);
  }
  return out;
}
