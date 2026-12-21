# 77986602 — the merge-quarantine panel: Gates section + Git-tab pointer

**Card:** `77986602`. **Owner pick:** request `50715e0d`, "C · Gates section + A's pointer on the Git tab (designer rec)". **Mockups:** vault `Projects/Loom/Mockups/2026-12-19 Merge quarantine/`.

## What was built

- `packages/web/src/components/mergeQuarantine.tsx`: `MergeQuarantineSection` (a "Quarantined repos" section on the Gates page, above lane occupancy, filtered by the page's existing project chips) and `MergeQuarantinePointer` (one line on a project's Git tab, shown only while one of that project's repos is quarantined, with an "Open Gates" button).
- `packages/web/src/lib/mergeQuarantine.ts`: the wire shapes and every derivation (tags, the project join, orphan grouping, the clear headline, the response rows, the confirm copy). Unit-tested by `packages/web/test/merge-quarantine.mjs`.
- `api.mergeQuarantineList` / `api.mergeQuarantineClearByPath` through a new `internalCall` helper: `/internal/*` is default-deny on the daemon, so the GET must carry the loopback bearer too (an ordinary `get` sends none).
- e2e: `packages/web/e2e/merge-quarantine.spec.ts` on its own isolated daemon. `fixtures/isolated-daemon.ts` gained `restart(beforeBoot?)` because quarantine latches are only re-armed at boot; `fixtures/merge-quarantine-seed.mjs` plants latches through the daemon's own writer while the daemon is stopped.

## Do not

- **Do not clear by latch id from this panel.** Every row clears with `POST /internal/merge-quarantine/clear-by-path {repoPath}` using the exact recorded `repoPath`. A PASS-2 orphan's stem is refused by id (card `3dcb1892`), the orphan file has no row of its own, and the project-resolved `/clear` can't reach a repo in no project.
- **Do not paraphrase the server.** `reason` and `alsoReleasedWarning` print byte-for-byte; the headline pill ("Lifted", "Still quarantined", "Was not quarantined", "Not lifted") is derived only from `stillQuarantined`, `wasQuarantined` and `liftedRepoPaths`, never from the prose. Every other field is under "Raw response".
- **Do not invent list fields.** The list route has no `kind`, no `stillBlockedCoOccupants`, and can't tell a boot-pending latch from an active one, or a degraded unresolved path from a fresh orphan. Tags come only from `placeholder`, `branch` (the UNREADABLE placeholder string), `orphanLatchFiles` and `registered`. Showing pending/degraded needs a daemon field (a separate card).
- **Do not drop the confirm step.** A clear lifts a fail-closed safety latch. The confirm opens focused on "Keep it", and Escape cancels.
- **Do not treat the project join as authoritative.** `repoPath` is matched to a project client-side with a folded path compare (separators, trailing slash, Windows case). It only decides which name a row shows and which chip it falls under; the clear always sends the recorded path, so an over-match can mislabel a row but never clear the wrong repo.

## Known limits

- After a clear the list is refetched and the server's list decides what remains. A cleared repo that left the list keeps its response as a dismissible receipt until the page is left; nothing is persisted.
- "cleared k of N" for an orphan group is the peak claimant count seen on this page, not a server count, so it starts fresh on every page load.
- Both new api members classify as WRITES in `test/platform-edition.mjs`'s fail-closed classifier (they don't use a read helper). The list GET genuinely needs the write-tier bearer, so that is accurate.
- Not built from the mockup: C's "No project" filter chip and per-chip counts (the page's filter is shared with history and lanes, which have no "no project" bucket; an unregistered repo shows under "All" labelled "No project"), and the tree-row "5 quarantined" count.
