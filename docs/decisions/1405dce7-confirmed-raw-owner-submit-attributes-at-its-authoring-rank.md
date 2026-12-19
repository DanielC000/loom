# 1405dce7 — a CONFIRMED raw owner submit is attributed at its captured authoring rank, never a hook-time mint

Follow-up to 1262d003 (which captured `Live.pendingRawOwnerSubmitSeq` at raw authoring time for the DROP marker) and 2400d0bc (rank, never wall-clock, orders attributions). The UserPromptSubmit confirm path called `attributeOwnerText(live, pending)` with no seq, minting a fresh rank at hook time. A composer entry enqueued between raw A's Enter and A's hook therefore ranked below A, `attributePulledOwnerText` skipped it on `inbox_pull`, and `recentOwnerTurns[0]` stayed the older A.

The confirm path now passes `live.pendingRawOwnerSubmitSeq` (the rank minted in `writeStdin`). Consistent with 2400d0bc: no wall-clock; no fresh mint for a late entry; `attributeOwnerText` clears the race marker only when the rank is strictly newer, so a stale authoring rank cannot clear a newer marker.

The seq is passed straight through, with no `?? undefined` fallback: `pendingRawOwnerSubmit` and its seq are set and cleared together at every site, so a null seq on this branch is unreachable. Were it ever reached, null means "unknown rank" (270b963c) and `attributeOwnerText` never clears a race marker for it, so it fails closed; a fallback to a fresh mint would fail open (a fresh rank clears any marker).

Other attribution sites checked: `submit()` origin members and the plain `ownerText` param pass the entry's enqueue-time `ownerTextSeq` (already an authoring rank); the codex-side pull path attributes no rank; `markOwnerRawSubmitDropped` already uses the captured rank. Only the confirm path minted at hook time.

Test: `pty-raw-owner-text-hook-prompt-confirm.mjs` section 13 G.

## Verification (negative-control `--ref 2ce647a80`, the pre-fix tip, file `packages/daemon/src/pty/host.ts`, test `pty-raw-owner-text-hook-prompt-confirm.mjs`)

- `red=BEHAVIOURAL failingAssertions=1 green=pass restore=verified => OK` — reddens 13 G.
- The now-removed `?? undefined` fallback is unreachable, so no mutant can be behavioural on it; the marker-clear invariant it would have broken is guarded by `pty-owner-attestation.mjs` tests 3/17/18.

## Do not

- Do not call `attributeOwnerText` for a raw owner submit without the captured `pendingRawOwnerSubmitSeq` (a hook-time mint outranks any composer entry authored in between).
- Do not clear `pendingRawOwnerSubmitSeq` before the attribution reads it.
