# Card 964ca6a4, final round: prediction, written before the first run of the new tests

Dialog-footer text is written below in escaped or described form only. Indices are UTF-16 units of the collapsed frame. TS reference for the fold-in: the primary repo's `packages/daemon/src/pty/host.ts` at `dd9df9037` (commit 961ef636), lines 1623-1690, because this worktree's reference copy predates it; and `packages/daemon/test/claude-mid-session-modal-quoted-footer.mjs` (QF below). The rest of the detector, the classifier and `modalDismissedBy` are unchanged between the two copies except that `modalDismissedBy` now stores the last-footer search in a variable (same result).

## Ruling 3: the two trust wordings (hand-derived, the reviewer's oracle)

Input: `Is this a project you trust?` + newline + `⏵⏵ accept edits on (shift+tab to cycle)` + newline + `Is this a project you created or one you trust?`. No footer words. known = workspace-trust. `question_end` = the end of the LAST match of either wording = the end of the frame, so nothing follows the question, no chrome after it, classifier returns live: `workspace-trust`. With `m6123` (min) the end is the old wording's end, the chrome follows it, the verdict is quoted, there is no footer: `None`.

## Ruling 4: unkilled branches (hand-derived)

| Id | Input (collapsed shape) | Expected | Mutant and its result |
|---|---|---|---|
| F1 | cancel hint, then a 30-dash box and `❯`, then the confirm hint | the footer ends at the LATER half (the confirm hint, after the box): no box follows, `unknown-modal` | m6133 (footer end = the cancel half only): box follows, `None` |
| F2 | cancel hint, middle dot, confirm hint, 30-dash box, `❯`, `Enter to choose` | last hint across wordings is `choose` (after the box), end after it: `unknown-modal` | m6150 (first hint instead of last): end before the box, `None` |
| D1 | box, last footer, box (collapsed) | `modal_dismissed_by` = true (the LAST box is after the footer) | m6151 (first box): false |

## Fold-in rows (QF, expected values are the TS test's own, ORACLE)

Constants as in QF: CONFIRM, CANCEL, FOOT = CONFIRM + ` · ` + CANCEL, built from parts.

| Row | QF line | Expected |
|---|---|---|
| A: worker window, footer in double quotes (closing quote after it) | 62 | `None` |
| cut(A) with PLAIN_A as echo, turn open | 63 | `None` (fragment: 24 units of context `paragraphfor"` ... all inside the echo) |
| same, turn closed, and with no flag | 64 | `unknown-modal`, `unknown-modal` (no closing quote yet) |
| B: lead prose window (closing quote after the footer) | 65 | `None` |
| cut(B), no echo | 67 | `unknown-modal` (named residual) |
| HAZARD: last option row ends in a backtick, then the footer at the end | 69-70 | `unknown-modal` (the char before the footer is not evidence) |
| READ_OUTPUT (footer at the end of a quoted string) | 71-72 | `None` |
| isQuotedFooter rows: straight double, curly double, single, backtick, closing only | 91-95 | true x5 |
| isQuotedFooter: opening quote only (backtick row, straight row), idle chrome after, /effort after, unquoted prose, bare footer, interrupt hint after | 97-103 | false x7 |
| footerIsOwnEchoFragment: partial echo; unrelated text (the TS passes start 31, one past the real start, and an end past the frame: the slice clamps); echo `short` | 106-109 | true, false, false |
| partial footer chunk of the own prompt, turn open | 111 | `None` |
| same, turn closed or no flag | 112 | `unknown-modal`, `unknown-modal` |
| fewer than 16 units of context before the footer | 115-116 | false |
| `Is this a project you trust?` + CRLF + quoted footer | 118 | `workspace-trust` (the quote hands the classifier no footer; bare text stays live) |
| same + CRLF + live mode chrome | 119 | `None` |
| partialTail with no echo | 120 | `unknown-modal` |
| assistant prose with the unquoted footer; footer then idle chrome; footer then /effort repaint; footer then the interrupt line | 121-123 | `unknown-modal` x4 |
| real modal fixtures | 126-128 | already rows MH 70-73 |

Not ported (host-level, need the P8-5 actor): QF section 5, lines 131-172.

The QF line numbers in the table above were written from memory of the file's order and are approximate; the tests cite the real lines (60-68, 88-91, 98-116, 119-121; host-level section 5 is 144-170). Expected values do not depend on them.

## Mutants

| Id | Mutation | Predicted failing assertion |
|---|---|---|
| m6133 | footer end is the cancel half only | F1 |
| m6150 | first enter hint instead of the last | F2 |
| m6151 | `last_composer_box` keeps the first box | D1 |
| m6152 | the final return ignores the quoted flag (uses a spare id as a wiring mutant; the unmutated run is the control) | row A |
| m6153 | the quote check looks at the char BEFORE the footer | the opening-quote-only rows (HAZARD and the two false rows) and row A |
| m6154 | the right curly double quote is not a quote char | the curly isQuotedFooter row |
| m6155 | the echo fragment ignores the open-turn flag | the turn-closed rows |
| m6156 | no minimum of context before the footer | the fewer-than-16 row |
| m6157 | the fragment window starts at 0 instead of footerStart - 24 | the partial-footer-chunk row (the leading `>` is not in the echo) |
| m6158 | a quoted footer is still handed to the classifier | `workspace-trust` + CRLF + quoted footer + chrome row (None becomes `workspace-trust`) |
| m6123 | (rerun with the filter widened to every unit test) | killed by the both-wordings detector row as well as the dialog test |

Each is killed only by a failing assertion at the committed tip, with the unmutated run as the control.
