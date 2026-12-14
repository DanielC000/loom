# 081a51d2 — refuse a hook-supplied engine session id another session row already holds

Card 165c2ee4 validates only the SHAPE of an engine session id at capture. A session holding its own hook token could still report a DIFFERENT session's valid id at SessionStart; Loom persisted it and the next resume ran `--resume <that id>`.

## Evidence (measured 2026-12-14, hermetic, no auth, temp config homes, planted fake files)

- claude 2.1.346: `--resume <uuid>` resolves a transcript under ANOTHER project dir (lookup succeeds, proceeds to the auth check); a nonexistent id gets "No conversation found". So the lookup is not cwd-scoped. Loom's own `resolveTranscriptFile` fallback scan is equally global.
- codex-cli 0.153.4: `exec resume <uuid>` finds a rollout planted with a different cwd; a nonexistent id gets "no rollout found for thread id".
- The hook token binds one `/internal/hook` call to ONE row (`verifyHookToken`), so a caller can only poison its own row.
- No current path makes two rows share an id: resume/restore/companion-recycle reuse the same row; fork and revive pre-assign a fresh id to the NEW row (`--resume <src> --fork-session --session-id <new>`, `buildSpawnArgs`); recycle successors start NULL. The live DB nevertheless held one legacy pair of archived manager rows sharing an id (an early path, since removed), so a row re-reporting the id it already stores is never refused.
- Not settleable from code: which id a fork's first SessionStart reports. The refusal cannot make that worse: a fork row is seeded with its own id, so a report of its own id is a no-op, and a (hypothetical) report of the source's id is now refused instead of overwriting the fork row.
- NTFS resolves an UPPER-cased claude transcript id to the victim's lowercase file, and the codex rollout lookups matched any filename that merely CONTAINED the id (`f.includes(id)`), so a fragment (the last uuid group, even `e`) resolved to a victim's rollout.
- Review of the codex path (probe on `codex-concurrent-same-cwd-exclusion.mjs`'s own fixture with the held predicate wired as production wires it): refusing a held id inside the codex capture scan leaves the rightful owner with no id (unresumable), or, when the sibling's file shifts, produces an undetectable two-way swap. That is exactly what ADR 184fd82e rules out.

## Decision

`PtyHost.commitEngineSessionId` (the single sink) treats the two id sources by how trustworthy they are:

- **claude SessionStart hook, including rotation (hook-supplied, agent-reachable): REFUSED** when any OTHER session row holds the id, in any state (archived included), compared CASE-INSENSITIVELY (`lower()` on both sides in `Db.isEngineSessionIdHeldByOther`; no schema change). It writes nothing, broadcasts nothing, logs length+hash only, and appends a durable `engine_session_id_refused` event on the REFUSING row (`reason`, `source` = claude-hook | rotation, `len`, `hash`), at most ONE log line and ONE event per (spawn, id, case-folded) so a SessionStart flood is bounded; a second, distinct held id in the same spawn files its own event.
- **codex rollout capture (disk-derived, `session_meta` in CODEX_HOME): EXEMPT, ADOPTED.** A held id is adopted exactly as before this card, and a durable `engine_session_id_collision` event (`source: "codex-capture"`, `len`, `hash`) is recorded on the ADOPTING row, so the ADR's "detectable collision" is actually recorded. Planting a rollout needs write access to CODEX_HOME, so the refusal would buy little there, and (ADR 184fd82e) rejecting a candidate "based on what's already claimed" punishes the rightful owner of the file.

A rotation of a row's OWN id to a fresh id stays accepted. A row re-reporting the id it already stores short-circuits before the held check, and a re-report of its own id in a DIFFERENT case is a no-op that keeps the stored case (no write, no ROTATED log, no rotation row). The ROTATED log line is emitted only after the commit is accepted.

Every codex rollout lookup by conversation id (`resolveTranscriptFile` and so transcript read, exists, snapshot and ctx telemetry; the archive restore walk, which MOVES a file; the archive hint check) requires a FULL UUID id and an exact, case-sensitive `-<id>.jsonl` filename suffix (`rolloutFileNamesConversation`, `pty/engine-session-id.ts`). A fragment or non-UUID id resolves to nothing.

## Accepted trade-offs

- A human `/resume` typed inside a plain session that picks a conversation another Loom row holds is now refused: Loom keeps tracking the old id. That is indistinguishable from an attack (the hook's source field is forgeable), so it is not special-cased.
- A codex session can still adopt another row's id (the ADR 184fd82e residual); it is now recorded, not prevented.
- The codex give-up diagnostic (`captureCodexEngineSessionId`'s exhausted-ladder line) logs raw rollout ids. That pre-existing line is left alone; it is no longer reachable through a held-id refusal because the codex path never refuses.

## Do not

- Do not refuse at `resume()` time: with two rows sharing one id the victim and the attacker are indistinguishable, so a resume-time refusal lets the attacker deny the victim its own resume.
- Do not refuse (or skip/exclude) a held id on the codex capture path: that recreates the ADR 184fd82e regression (unresumable rightful owner, or an undetectable swap). Adopt and record the collision.
- Do not put the id, or the holder's row id, in the lines and events THIS card adds (the refusal and collision log lines and event details): the holder id is a cross-session oracle. The pre-existing per-hook `[hook] … session_id=` line is out of scope and unchanged.
- Do not exclude archived or exited rows from the held check: their transcripts still exist and still resolve.
- Do not make the held comparison, or the own-id comparison, case-sensitive: NTFS resolves an upper-cased id to the lowercase file.
- Do not match a codex rollout filename by substring or accept a non-UUID id in any codex transcript lookup: only the exact `-<full uuid>.jsonl` suffix.
- Do not add a UNIQUE index on `sessions.engine_session_id`: legacy duplicate rows would break the migration.

## Rust-port parity

The port's equivalent of `commitEngineSessionId` needs: for the claude SessionStart handler and rotation, refusal when any other row in any state holds the id (compared case-insensitively), nothing written or broadcast, a durable `engine_session_id_refused` event on the refusing row with `{reason, source, len, hash}` only, deduped per (spawn, id); for codex rollout capture, NO refusal: adopt the id and file a durable `engine_session_id_collision` event `{source, len, hash}` on the adopting row; the own-stored-id short-circuit (case-insensitive, keeping the stored case) before any check; the ROTATED log only after acceptance; and the full-UUID, exact `-<id>.jsonl` suffix rule at every codex rollout lookup (read, exists, snapshot, archive restore). Never refuse at resume time.
