# Card 964ca6a4: prediction, written before the first test run

Subject: `crates/loom-engine/src/modal.rs`, a port of `detectMidSessionModal` (host.ts:1621-1652), `classifySpecificModal` (1673-1696), `modalDismissedBy` (1712-1716) and the frame-reset cut (1625, 13098). Every expected value below is derived by hand from the TS source, or taken from the TS test file when marked ORACLE. Nothing here was run. A mismatch at the first run is reported, never adjusted away.

Notation: `box` = `[─━]{20,}❯` after collapse. `q` = the end of the question text. Collapse removes ANSI CSI sequences and JavaScript whitespace; a signature search is ASCII case-insensitive.

## A. Corpus `synthetic-screens.json` (14 strings, no echo, TS has no expected value for them; hand-derived)

| # | String | Derivation | Expected |
|---|---|---|---|
| 0 | ESC-split "accept edits on (shift+tab to cycle)" | no `esctocancel`, known none | None |
| 1 | "plan mode…on then later accept edits on" | no footer words | None |
| 2 | "accept edits on ... auto mode on ... plan mode on" | no footer words | None |
| 3 | "bypass permissions on \u0085 shift+tab to cycle" | no footer words | None |
| 4 | "? shift+tab to cycle" | no footer words | None |
| 5 | "shift+tab to cycxle …" | no footer words | None |
| 6 | "Is this a project you trust? Enter to confirm · Esc to cancel" | known workspace-trust (1536); footer present (esc and enter); q = 22; min(esc, enter) >= 22 so footerAfter; no box after footerEnd; live (1686-1692) | `workspace-trust` |
| 7 | "Is this a project you created or one you trust? Enter to confirm" | known workspace-trust (new wording); no `esctocancel` so hasFooter false; classify with footer null: footerAfter false, rowsRe present but rowsEnd -1 so rowsAfter false; chrome regex on text after q = "?entertoconfirm" no match; live (1695) | `workspace-trust` |
| 8 | "Allow external CLAUDE.md file imports? Enter to confirm · Esc to cancel" | collapsed text is "...externalCLAUDE.mdfileimports?...": `externalimports` is NOT a substring (CLAUDE.md sits between), so known is the generic footer name; hasFooter true; box none; the generic name skips the classifier (1641) | `unknown-modal` |
| 9 | "3 new MCP servers found. reject all" | known mcp-server-enable; no footer; no rowsRe; classifier returns live at 1694 | `mcp-server-enable` |
| 10 | "Enter to confirm   Esc to cancel" | collapsed "entertoconfirmesctocancel" (14 + 11 units). known = enter-esc-footer (fallback, 1610). escIdx = 14 (1632). enter match at 0, end 14 (1633). hasFooter true. footerEnd = max(14 + 11, 14) = 25 (1635). `flat.slice(25)` is empty so no box (1640). known is the generic name so the classifier is skipped (1641). hasFooter so return `unknown-modal` (1651) | `unknown-modal` |
| 11 | "\x1b[31mred\x1b[0m \x1b[ broken csi \x1b[999 tail" | no footer words | None |
| 12 | "" | empty | None |
| 13 | "İSTANBUL PLAN MODE ON" | no footer words | None |

My first-checkpoint paragraph for row 10 was wrong (it called the row an uncertain case); this derivation is the one that stands.

## B. TS test assertions ported verbatim (ORACLE: the TS test file states the value)

claude-mid-session-modal-hold.mjs (constants at :53-56; `echoed` at :82):

| Row | TS line | Expected |
|---|---|---|
| MODAL | 59 | `unknown-modal` |
| ANSI-split footer | 60-61 | `unknown-modal` |
| MODAL + bottom border `╰──╯` | 62 | `unknown-modal` (`╯` is not `❯`, so no box) |
| trust question + row + footer | 63-64 | `workspace-trust` |
| ORDINARY | 65 | None |
| empty | 66 | None |
| "press Esc to cancel the run" / "Enter to confirm" | 67 | None, None |
| MODAL + COMPOSER_BOX | 68 | None |
| REAL_FIRST_SCREEN_RAW | 70 | `unknown-modal` |
| REAL_FIRST_SCREEN_RAW + REAL_STATUS_REPAINT_AFTER x8 | 71-72 | `unknown-modal` |
| OWNER_SECOND_SCREEN ("Enter to continue") | 73 | `unknown-modal` |
| both quoted real screens followed by COMPOSER_BOX | 74-75 | None, None |
| OWNER_SECOND_SCREEN before its "←/→" | 76 | None |
| MODAL + 3050 x | 77 | None |
| MODAL + ESC[2J ESC[H + ORDINARY | 78 | None |
| ORDINARY + ESC[2J ESC[H + MODAL | 79 | `unknown-modal` |
| quoted footer + COMPOSER_BOX | 80-81 | None |
| "> " + echoed with echoText = echoed | 83-84 | None |
| "> " + echoed without echo | 85 | `unknown-modal` |

The host-layer lines (87-448: hold, release, escalation, settle, candidate freeze, chokepoint) need the P8-5 actor and are NOT ported. Line 347 (F3b) has a pure half, ported as a row in section C.

workspace-trust-dialog-signature.mjs: 32-33 (REAL quoted bytes, None), 34-35 (REAL dialog frame, `workspace-trust`), 30-31 (positive control: `detect_blocking_dialog_signature` on the quoted bytes is `workspace-trust`), 37-38 (`Is this a project you trust?\r\n`, `workspace-trust`), 40-41 (`Some new dialog` + footer, `unknown-modal`), 42-43 (question + rows, no footer, `workspace-trust`), 46-47 (`external-imports`), 48-49 (`mcp-server-enable`), 50-51 (`mcp-server-enable` with chrome after), 52-53 (`external-imports` with chrome after), 54-55 (quoted full mock + 40 dashes + `❯ `, None). Lines 15-25 (`detectBlockingDialogSignature` / `...Newest...`) are already in dialog/tests.rs.

## C. Hand-derived rows (labelled hand-derived in the tests)

| Id | Input | Derivation | Expected |
|---|---|---|---|
| H1 | "● The trust question reads: Is this a project you trust?\n⏵⏵ accept edits on (shift+tab to cycle) · ctrl+c to cancel" (TS 347, pure half) | no `esctocancel` ("ctrl+ctocancel"); known workspace-trust; footer null; rows absent; chrome `acceptediton` after q so quoted; falls through; no footer | None |
| H2 | "Enter to confirm · Esc to cancel" + " Is this a project you trust? " + "⏵⏵ accept edits on" | footer BEFORE the question: min(esc, enter) < q so footerAfter false; rowsAfter false; chrome after q so quoted; fall through; hasFooter | `unknown-modal` |
| H3 | "Enter to confirm Is this a project you trust? ⏵⏵ accept edits on Esc to cancel" | enter before q, esc after: min < q so footerAfter false; chrome after q; quoted; hasFooter | `unknown-modal` |
| H4 | "Is this a project you trust?\n Yes, I trust this folder" + 30 dashes + "❯" (no footer) | rowsAfter; structureEnd = rowsEnd; box after; classifier stale | None |
| H5 | "Is this a project you trust?\n Yes, I trust this folder" + 30 dashes + "❯ " + "Enter to confirm · Esc to cancel" | footerAfter and rowsAfter; structureEnd = max = footerEnd; no box after footerEnd; the 1640 check also passes (box before the footer); live | `workspace-trust` |
| H6 | "Esc to cancel · Enter to confirm" + 30 dashes + "❯" + "Esc to cancel" | last esc is after the box; enter before the box; footerEnd = max(last esc end, enter end) = last esc end, no box after | `unknown-modal` |
| H7 | MODAL + ESC[3J + ORDINARY | `\x1b\[[23]J` cuts at 3J; remainder has no footer | None |
| H8 | MODAL + ESC[1J + ORDINARY | 1J is not a reset; footer remains | `unknown-modal` |
| H9 | "Enter to choose · Esc to cancel" | `enterto(choose)` | `unknown-modal` |
| H10 | "Enter to select · Esc to cancel", "Enter to accept · Esc to cancel" | the other variants | `unknown-modal` x2 |
| H11 | "Enter to confirm ·" (15 units collapsed) as echo of a tail that is "Enter to confirm · Esc to cancel" | echo shorter than 16 is not removed, footer intact | `unknown-modal` |
| H12 | echo "Enter to confirm ·E" (16 units) | removed; the tail leaves "sctocancel": no enter, no esc | None |
| H13 | echo "Enter to confirm · Es" (17 units) | removed; leaves "ctocancel" | None |
| H14 | question "Is this a project you trust?" + 3050 x, no footer | the cap drops the question: None. Without the cap: footer null, rows absent, chrome none after q: live, so `workspace-trust` | None |
| H15 | 3050 x + "Is this a project you trust?" | question inside the cap | `workspace-trust` |
| H16 | echo occurs twice in the tail | both removed (split/join) | footer text in both: None |
| H17 | frame cut: "a" ESC[2J "b" ESC[3J "c" | cut index after the LAST erase = index of "c" | Some(that index) |
| H18 | frame cut: no erase, ESC[H, ESC[1J | no cut | None |
| H19 | modal_dismissed_by("") | no box | false |
| H20 | box only (no footer) | search returns -1 < box index | true |
| H21 | footer then box | last esc start < box index | true |
| H22 | box then footer | last esc start > box index | false |
| H23 | footer only | no box | false |
| H24 | 19 dashes + ❯ | below 20 | false |
| H25 | enter-esc generic footer with quoted trust text, `known` Some | n/a | covered by B |
| Q1 | `question_end("mcp-server-enable", "rejectall…mcpserver")` | max of the two ends = end of `mcpserver` | Some(that end) (dialog.rs unit test) |
| Q2 | `question_end("mcp-server-enable", "mcpserver…rejectall")` | end of `rejectall` | Some(that end) |
| Q3 | `question_end("mcp-server-enable", "mcpserver")` | one pattern absent: the TS `Math.max(-1, end)` still gives the present end | Some(end of mcpserver) (note: the TS classifier only runs after known matched, so the absent case cannot reach it; the unit test pins the max, not that edge) |
| Q4 | trust old, trust new wording, external-imports | end of the last match | Some(end) |
| Q5 | an unknown name | the TS has no regexes: `questionRes` undefined | None |

## D. Mutants (ids m6114-m6132; m6133 spare; none left for a separate control id, the control is the unmutated run `mutate.mjs` already does per (crate, filter))

Each is killed only by an assertion failing in a test that passes on the clean tip.

| Id | Mutation | Predicted failing assertion |
|---|---|---|
| m6114 | remove the 3000-unit cap | H14 (None becomes `workspace-trust`) and B-row TS 77 (None becomes `unknown-modal`) |
| m6115 | no cut after an erase | B-rows TS 78 (None becomes `unknown-modal`) |
| m6116 | reset class `[23]` becomes `[2]` | H7 (None becomes `unknown-modal`) |
| m6117 | no echo removal | B-row TS 83-84 (None becomes `unknown-modal`) |
| m6118 | echo minimum 16 becomes 17 | H12 (None becomes `unknown-modal`) |
| m6119 | drop the stale-box check at 1640 | B-row TS 68 (None becomes `unknown-modal`) |
| m6120 | drop the generic-name guard at 1641 | B-row TS 59 (`unknown-modal` becomes `enter-esc-footer`) |
| m6121 | swap the classifier's stale and live result | H4 (None becomes `workspace-trust`) |
| m6122 | quoted returns `known` | H1 (None becomes `workspace-trust`) |
| m6123 | `question_end` takes the min of the compound | dialog.rs Q1 (equivalent at the `detect_mid_session_modal` level: for mcp/external the classifier is always live, so only the unit test kills it) |
| m6124 | footerAfter uses max(esc, enter) instead of min | H3 (`unknown-modal` becomes `workspace-trust`) |
| m6125 | no chrome check (quoted never returned) | H1, H2, H3 |
| m6126 | hasFooter needs only `esctocancel` | B-row TS 67 second half ("Enter to confirm" is still None) stays; first half "press Esc to cancel the run" (None becomes `unknown-modal`) |
| m6127 | drop `choose` from the enterto set | H9 (`unknown-modal` becomes None) |
| m6128 | `modal_dismissed_by` returns false when there is no footer | H20 (true becomes false) |
| m6129 | first `esctocancel` instead of last | H6 (`unknown-modal` becomes None) |
| m6130 | structureEnd uses min instead of max | H5 (`workspace-trust` becomes None) |
| m6131 | return `unknown-modal` even without a footer | B-row TS 65 (None becomes `unknown-modal`) |
| m6132 | no-rows signature returns quoted instead of live | B-row TS 48-49 (`mcp-server-enable` becomes None) |

## E. What these checks do not cover

- No TS oracle exists for the 14 corpus rows or the hand rows; they are derived by reading, so a shared misreading of the TS would pass both. The ORACLE rows come from the TS tests, which ran green on the TS.
- The B-row real bytes (trust dialog frame, quoted reply) are taken from the committed TS fixtures.
- UTF-16 index behaviour at the 3000-unit cut with a surrogate pair split is tested for no panic only (the TS keeps the lone surrogate, Rust turns it into U+FFFD, no signature depends on it).
- Everything the actor does (hold, timers, writes, candidate freeze, settle) is the P8-5 card.
