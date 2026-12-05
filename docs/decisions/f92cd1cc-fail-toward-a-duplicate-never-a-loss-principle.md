# f92cd1cc — "fail toward a duplicate, never a loss" principle (commit, not a card)

Source: commit f92cd1cc (originally cited as `88f11385`, a pre-rewrite sha of the same commit that no longer resolves)

## ⚠️ Namespace note

This id resolves as a git commit (`f92cd1cc41d3f639e93995ceafd2ebb5d01e41c6`; the earlier citation `88f11385` was a pre-rewrite sha of it and does not resolve in this repo, `fix(pty): hold a give-up requeue and stop the purge misattributing it`, 2026-07-29), not a board card. Every `pty/host.ts` inline citation of it is bare (`principle (88f11385)`, still the pre-rewrite id), never labelled "card" — the shape `docs/extraction-program.md`'s Step 0 warns about (a card id and a commit sha look identical) shows up instead in `docs/decisions/ccb407eb-give-up-exhausted-terminal-branch-policy.md`'s Topic C section, which labelled it "card 88f11385" in error (corrected there to `commit f92cd1cc`). Card `c37d86c7` (2026-09-22) merged the three files that used to collide under the `ccb407eb` id into this single record — the prior "documented stop, never create/extend" caution here was about avoiding a FOURTH colliding file before that merge landed; it no longer applies now that `ccb407eb` is one file. Any anchor for THIS id (`88f11385`) MUST use the `sha:` sigil (`@decision sha:f92cd1cc`); a bare `@decision 88f11385` would incorrectly resolve it as a board card.

## Narrative

A recurring design principle cited at multiple sites in `pty/host.ts`'s give-up/requeue machinery: when a choice is between silently DROPPING a message and risking a DUPLICATE delivery, always fail toward the duplicate. A `hasAmbiguousMatch` content match spanning more than one distinct `batchId` (card `2b73179b`) resolves to `null` rather than guessing, and a `purgeConfirmedGiveUpRequeue` match under the same condition (card `bc0774c4`) purges nothing rather than guessing — both accept a possible extra duplicate delivery over a possible silent loss.

## Do not

- Do not resolve an ambiguous multi-`batchId` match by guessing (an age-based or first-match tie-break) to avoid a possible duplicate — a wrongly-resolved guess can silently drop or misattribute a real, undelivered message, which is strictly worse than an extra duplicate.

## Source

Inline comment in `packages/daemon/src/pty/host.ts` (`hasAmbiguousMatch`'s function doc), as of commit `aa03708339742275d878084c25a14d0392f20568`. Relocated by card `a0dc995a` (tranche 42 on `pty/host.ts`). Condensed, not verbatim.
