# 494332aa — a ship-state stamp cached by the drawer's lazy backfill is marked as read-time, re-derived on each REST read, and never reported as "at merge"

## Narrative

Decision `1eebc46a`'s lazy backfill (`GET /api/tasks/:id`) writes a git-scan result onto the task row ONCE and then never looks again (the guard was `!mergedSha || mergedVerification == null`). Two consequences were found by the rust-port judge:

- A REST read made before the ledger rows exist froze a read-time verdict (e.g. `"trailer-only"`), and a later correction or revocation never reached REST or the web board/drawer, which read the persisted `mergedSha`/`mergedVerification` columns directly.
- MCP `tasks_get` exposes the persisted `mergedVerification` as `mergedVerificationAtMerge` ("frozen at landing", decision `634edd2b`), so it labelled that read-time value "at merge".

## Decision: (b) marked backfill, plus a bounded slice of (a)

A new nullable column `tasks.merged_stamp_source` (`Task.mergedStampSource`) records provenance:

- `null` — a real landing wrote the stamp (`updateTask` with `mergedSha`, which also CLEARS the marker), or a legacy row of unknown origin (treated exactly as before: frozen, shown as at-merge).
- `"backfill"` — the whole stamp is a read-time scan (written by the REST backfill, or by the deferral auto-clear's blocker cache-fill).
- `"backfill-verification"` — the sha came from a real landing; only the tier was filled in by a scan.

Behaviour:

- MCP `mergedVerificationAtMerge` is `null` whenever the marker is set. MCP never labels a read-time value "at merge". The internal `mergedStampSource` key is stripped from MCP rows (no MCP shape change).
- REST `GET /api/tasks/:id` re-derives a marked stamp on every read (one single-task scan, the same cost the unstamped path already paid): it refreshes a changed sha/tier (a positive scan is always applied, e.g. a trailer-only tier upgrading to `ledger` once ledger rows exist). A real landing's stamp (marker `null`) is never overwritten or dropped; a `"backfill-verification"` row only ever has its tier refreshed, never its sha.
- **Drop rule — DEFINITIVE negative only.** A stamp is dropped (`"backfill"`: whole stamp; `"backfill-verification"`: tier reset to null, real sha kept) only when `resolveMergedInfo(...).definitiveNegative` is true, from `getTaskMergedInfoDetailed` (`git/worktrees.ts`): the repo resolved and the scan completed readable and NON-truncated, the branch has no trailer candidate at all, and the worker-tip ledger holds no row for it. Every other null — no repoPath, a moved/missing repo, a git error or timeout, a landing older than `MERGED_LOOKUP_SCAN_LIMIT` (the scan reports `truncated:true` for both limit-hit and failure), a candidate that failed verification, a ledger row that failed to re-verify — means "the scan could not see it" and leaves the stamp unchanged. This matters beyond display: the deferral auto-clear's blocker cache-fill and `relations` open-blocker checks read the stamp.
- REST rows carry the new `mergedStampSource` key (the web `Task` type is the shared one; no web change needed — the web already renders from the row the route returns).

### Why not (a) alone (live `merged` on every REST read)

The web board LIST route deliberately never scans git (~40s at ~1200 cards, decision `1eebc46a`), and the drawer renders `mergedSha`, so a live `merged` field would leave the sha the UI actually shows unchanged, and would pay a scan for rows with a real, authoritative landing stamp. Re-deriving only the marked (read-time) stamps fixes the drawer's staleness where the cost is already accepted and leaves landing records alone.

### Residual

- The board LIST route still shows a cached backfilled sha until that card's drawer is next opened.
- A revocation that leaves a trailer candidate behind (verification fails), or leaves a ledger row, is NOT a definitive negative, so the stale stamp stays; only a clean absence drops it.
- A landing older than the scan window with no ledger row can never be refreshed or dropped (it stays whatever it was backfilled as).
- Pre-existing backfilled rows have a `null` marker (origin unknowable) and keep the old behaviour.

## Do not

- Do not write a backfilled value with `updateTask` or without `mergedStampSource` — an unmarked stamp is indistinguishable from a landing record and will be reported at-merge.
- Do not let the REST re-derivation overwrite or drop a stamp whose marker is `null`.
- Do not drop a marked stamp on a bare `merged === null` — require `definitiveNegative`; a failed or truncated scan is not a revocation.
- Do not expose `mergedStampSource` on MCP rows or treat it as a verification tier.

Test: `packages/daemon/test/task-merged-backfill-provenance.mjs`.
