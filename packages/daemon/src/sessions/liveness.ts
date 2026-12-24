import type { Db } from "../db.js";
import { TranscriptLook } from "./transcript.js";
import { isValidEngineSessionId } from "../pty/engine-session-id.js";
import { claudeAdapter } from "../pty/claude-adapter.js";
import { codexAdapter } from "../pty/codex-adapter.js";

/**
 * Dead-ID detection (§12-Q5). A stored session is unresumable once its engine transcript
 * JSONL disappears from ~/.claude/projects. Proactively mark such sessions dead so the UI
 * greys them out BEFORE the user clicks resume — file-existence is the primary trigger
 * (resume-failure is only a backstop, in SessionService.resume).
 *
 * @decision 20ddf9da — mark only on a positive "absent", from ONE listing per harness, taken off the event loop.
 */
export async function sweepDeadSessions(db: Db): Promise<number> {
  // The rows are read BEFORE the listing: a session that starts meanwhile is not judged by a listing older than it.
  const rows = db.listResumeCandidates().filter((s) => !!s.engineSessionId);
  const look = await TranscriptLook.preload((h) => db.listStoredEngineSessionIds(h), rows.map((s) => s.harness));
  let marked = 0, doubted = 0;
  let why = "";
  db.runInTransaction(() => {
    for (const s of rows) {
      // An invalid stored id (planted before the capture-time validation) is dead too — same stamp `resume()` applies.
      if (isValidEngineSessionId(s.engineSessionId)) {
        const v = look.of(s);
        if (v.state !== "absent") {
          if (v.state !== "present") { doubted++; why = v.state === "unreadable" ? `unreadable: ${v.code}` : "it holds no transcript Loom knows"; }
          continue;
        }
      }
      if (db.getSession(s.id)?.engineSessionId !== s.engineSessionId) continue; // rotated during the listing
      db.setResumability(s.id, "dead");
      marked++;
    }
  });
  if (doubted > 0) console.warn(`[liveness] ${doubted} session(s) left as they are: the transcript folder gave no answer (${why})`);
  return marked;
}

/**
 * Watch the engine's transcript store; re-sweep when a transcript is removed (debounced). The watch
 * MECHANISM (which directory, what to debounce, how to survive a transient FS error) is claude-specific
 * and lives behind the `HarnessAdapter` seam (card 2b099e48) — routed through `claudeAdapter.watchLiveness`
 * (Code Review B1: this is the seam's real consumer, not just its own module) rather than importing
 * `pty/claude-doctrine.ts#watchClaudeLiveness` directly. This function owns only the generic "what to do
 * when it fires" — re-sweep this DB's dead-session bookkeeping. Return type inferred from the adapter's
 * own `watchLiveness` signature (Code Review B3: no cast — the prior `as FSWatcher` compiled today only
 * because `watchClaudeLiveness` happened to return one; it would have silently mistyped a future `null`
 * return as a live watcher and thrown at the caller's `.close()` instead of failing the build).
 */
export function watchClaudeProjects(db: Db, onChange?: (marked: number) => void) {
  return claudeAdapter.watchLiveness(() => resweep(db, onChange));
}

function resweep(db: Db, onChange?: (marked: number) => void): void {
  sweepDeadSessions(db)
    .then((n) => { if (n > 0) onChange?.(n); })
    .catch((e) => console.warn(`[liveness] re-sweep failed: ${(e as Error)?.message ?? e}`));
}

/**
 * Code Review M6 (card 353f6dc4): the codex sibling of {@link watchClaudeProjects} — same generic
 * `sweepDeadSessions` re-sweep, watching `~/.codex/sessions` (`codexAdapter.watchLiveness`) instead of
 * `~/.claude/projects`. `codexAdapter` was previously defined but imported by NOTHING in the real serving
 * code — this is the first real consumer, mirroring `claudeAdapter`'s own usage above exactly.
 *
 * UPDATE (card 2ec60d9c): the "near-no-op" gap this doc originally called out is closed —
 * `pty/host.ts#captureCodexEngineSessionId` now discovers + reports a codex session's `engineSessionId`
 * (via the SAME `onEngineSessionId` event claude's SessionStart-hook branch fires), and
 * `sweepDeadSessions`'s own `storedEngineIdResumable(s.cwd, s.engineSessionId, s.harness)` call now threads
 * that session's `harness` through to the harness-aware resolution seam (`sessions/transcript.ts`) instead
 * of always resolving against claude's own JSONL path scheme. So this watcher is now a genuine, working
 * dead-session detector for codex, not just wiring waiting on a future capture mechanism.
 */
export function watchCodexSessions(db: Db, onChange?: (marked: number) => void) {
  return codexAdapter.watchLiveness(() => resweep(db, onChange));
}
