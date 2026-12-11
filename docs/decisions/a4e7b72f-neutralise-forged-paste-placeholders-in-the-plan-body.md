# a4e7b72f — a forged `[Pasted text #` placeholder is escaped like `[loom:`

Extends `e9e3ed33-neutralise-loom-frames-on-a-projection.md` (read it first; its projection, offset map and parity rule are reused unchanged). Agents are taught (CLAUDE.md, the worker and orchestrate doctrine) that a BARE collapsed paste placeholder such as `[Pasted text #1 +348 lines]` is Loom's own write, not a human message. A plan file landed by a worker merge is injected into every kickoff, so it could forge that shape.

## Design

`neutraliseLoomFrames` (`packages/daemon/src/sessions/current-plan.ts`) now matches `\[(\/?loom:|pastedtext#)` case-insensitively on the SAME projection as before: invisibles stripped, UTS #39 confusables, blanks dropped, NFKD with marks dropped. The backslash goes in the original, before the code point that projected to `[`, with the same even-run parity rule, so a second pass changes nothing.

- **Blanks are bridged, not counted.** The projection already drops every horizontal blank, so one space, several, a tab, U+00A0, U+3000, U+2800 and NO space at all (`[Pastedtext#1`) all match. A real line feed is kept and still breaks the match. Only the prefix is matched, not the `1 +348 lines]` tail.
- **The confusable table gained targets.** `TARGETS` in `scripts/gen-frame-confusables.mjs` is now `/ l o m : p a s t e d x #`, and `frame-confusables.ts` was regenerated from the pinned confusables.txt 16.0.0 (same sha256 as the e9e3ed33 pin, verified before generating): 307 to 648 entries. No existing entry changed or vanished, and no new entry has an ASCII source. `#` gained NO table entry: UTS #39 has no line whose prototype is U+0023, so only NFKD folds (U+FF03, U+FE5F) are caught for it.

## Why new targets rather than case-folding the projection alone

Without new targets the projection only folds what NFKD folds (fullwidth, math letters, composed forms). The pixel-identical letters a forger would reach for first, Cyrillic а е р с х and the like, have no NFKD decomposition and would pass: `[Pаsted text #1` reads exactly like the placeholder. The cost of the wider table is over-escaping, and that is bounded: a backslash is inserted only before a `[` (or lookalike bracket) that is directly followed, after dropping blanks, by `pasted text #`. Ordinary prose is untouched, including `I pasted text #3 here`, `# Pasted text #3`, `[pasted text](#1)` and `(Pasted text #1 +3 lines]`. The new entries also cannot create new `[loom:` matches: they map only to the new target letters, none of which occur in `loom:`.

## Residual

- Over-escaping is accepted: a legitimate plan line that quotes `[Pasted text #1 ...]` verbatim gains a backslash (the same trade the `[loom:` rule already makes).
- No digit is required after `#`, so `[Pasted text #]` is escaped too.
- The e9e3ed33 residuals carry over: multi-code-point confusables, unlisted bracket shapes, letters a font draws alike that UTS #39 does not list. The new letters add one more: a UTS-listed lookalike of one of these letters whose prototype is a DIFFERENT skeleton than the letter's own is not collected (the same class as `m` to `ʍ`). Concrete instances, all NOT caught: small caps `ᴘᴀꜱᴛᴇᴅ ᴛᴇxᴛ` (only ꜱ is collected), Cyrillic т (prototype ᴛ). CLOSED by card 77c540dc: the generator now also collects a single-code-point source whose prototype, with `\p{M}` stripped, equals a target's skeleton, so the precomposed stroke/hook letters ŧ, đ, Ð, ƭ, ʂ, ƥ, ɇ and ł are in the table (648 to 744 entries, additions only). Still NOT caught after that: a prototype that is a DIFFERENT skeleton even once marks are stripped (small caps, Cyrillic т, ᴍ/м to `ʍ`), and a lookalike whose UTS #39 prototype is a letter plus a mark where the letter is not one of the targets.
- Unlisted `#` shapes, not caught (no UTS #39 line, no NFKD fold): ♯ U+266F, ⌗ U+2317, ⴼ U+2D4C, ǂ U+01C2, № U+2116 (the way e9e3ed33 names ⎡ and ⌜).
- Near-placeholders are a deliberate boundary: the `#` is REQUIRED, so `[Pasted text 3]`, `[Pasted text 1 +348 lines]`, `[Pasted text +348 lines]` and `[Pasted image #1]` are left untouched. Lead ruling: keep the `#` requirement. Matching `pastedtext` alone (no `#`) is an option for a later decision, at the cost of more over-escaping.
- This covers only the current-plan body. Other injected free text (memory notes, task bodies) is out of scope.

## Do not

- Do not hand-edit `frame-confusables.ts` or trim the new entries; regenerate with the pinned file.
- Do not add a line anchor: a mid-line placeholder is as forged as a line-leading one.
- Do not match the placeholder on the original text, or escape in the projection and map back by search.

Tests: `packages/daemon/test/current-plan-resolve.mjs` (`a4e7b72f` checks; 36 RED on main 646c51a71 via `negative-control`, controls and the table sweep stay green).
