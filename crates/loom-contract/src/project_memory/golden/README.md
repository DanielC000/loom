# Goldens for the project-memory digest

`golden.json` holds, per case, an input and what the reference TypeScript returned for it. `gen.mjs` calls the reference's own functions (`buildFramedProjectMemory`, `floorRuleLine`, `leadOrWhole`, `buildRecallQuery`, `extractTaskSection`, `triggerMatchesKickoff`, `extractPathTokens`, `isKeyCitedInText`, `partitionPinnedForKickoff`, `pinnedPoolIdentityInput`) from this repository's built `packages/daemon/dist/sessions/`, so no expected string is typed by hand.

Regenerate after building the reference copy: `node crates/loom-contract/src/project_memory/golden/gen.mjs`.

| Tier or edge | Cases |
|---|---|
| floor and rest tiers, lead cut, floor rule, annotations | `tiers-fit`, `pinned-only`, `related-only`, `cited-note-renders-whole-and-first` |
| dropped-entry lines (long title, empty title, never delivered), cited-key line, its 15-key cap | `rest-dropped`, `cited-dropped-capped` |
| floor alarm | `floor-alarm`, `floor-ignores-the-related-reserve` |
| related drop `N of M` | `related-dropped` |
| budget edge, to the token | `budget-edge-fits`/`-drops`, `related-edge-fits`/`-drops`, `budget-edge-non-ascii-fits`/`-drops` |
| expiry, empty | `expired-only`, `expired-and-live`, `nothing` |
| rotation order (never delivered first, ICU key order, case twins) | `rotation-never-delivered-first`, `rotation-order-ties-on-key` |
| UTF-16 cut at a surrogate pair | `lead-cut-splits-a-surrogate-pair` |

The reference digest has no closing fence; the Rust frame adds `[/loom:project-memory]`, so the test appends it to the expected text. No fixture holds a Loom frame or a control character, so every expected string is also the neutralised output; the relayed-text rules have their own tests in `tests.rs`.
