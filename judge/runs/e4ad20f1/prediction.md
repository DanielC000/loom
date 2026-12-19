# Card e4ad20f1: prediction, written before the first run of the new tests

Port of primary `1e660ac9`'s 7 new modal-detector rows (`claude-mid-session-modal-quoted-footer.mjs` lines 79-82 and 113-129) into `crates/loom-engine/src/modal/tests.rs`. Production code is unchanged. The footer is built from parts in the tests. Indices are UTF-16 units of the collapsed frame; `CTX` = the 24 letters `abcdefghijklmnopqrstuvwx`.

## New tests (all expected GREEN at the first run, values hand-derived)

| Test | Input | Expected |
|---|---|---|
| `a_closing_left_double_quote_quotes_the_footer` | `see:` + footer + U+201C | quoted: true |
| `a_closing_left_single_quote_quotes_the_footer` | `see:` + footer + U+2018 | true |
| `a_closing_right_single_quote_quotes_the_footer` | `see:` + footer + U+2019 | true |
| `an_echo_holding_exactly_the_context_width_is_a_fragment` | frame `ZZZZ`+CTX+footer, echo CTX+footer+tail | window = the 24 units before the footer = CTX, all in the echo: true |
| `an_echo_one_unit_short_of_the_context_width_is_not_a_fragment` | same frame, echo CTX[1..]+footer+tail (23 units) | window of 24 starts with `a`, which the echo lacks: false |
| `sixteen_units_of_context_pass_the_fragment_minimum` | frame CTX[..16]+footer, echo the frame+tail | start 16, from 0, 16 < 16 is false, the needle is the whole frame, it is in the echo: true |
| `fifteen_units_of_context_fail_the_fragment_minimum` | frame CTX[..15]+footer, echo the frame+tail | 15 < 16: false |

## Mutants (m6214-m6222, `mutants.json`), predicted kill by assertion

| Id | Change | Killed by | Why |
|---|---|---|---|
| m6214 | drop U+201C from `is_quote_char` | `a_closing_left_double_quote_quotes_the_footer` | the existing curly row closes with U+201D only; this row is the only one with U+201C |
| m6215 | drop U+2018 | `a_closing_left_single_quote_quotes_the_footer` | only closer with U+2018 |
| m6216 | drop U+2019 | `a_closing_right_single_quote_quotes_the_footer` | only closer with U+2019 |
| m6217 | context 24 -> 25 | `an_echo_holding_exactly_the_context_width_is_a_fragment` | window takes the 25th unit `Z`, absent from the echo: false, want true |
| m6218 | context 24 -> 31 | same | the frame holds 28 units before the footer, `from` clamps to 0, the window holds `ZZZZ`: false, want true |
| m6219 | context 24 -> 23 | `an_echo_one_unit_short_of_the_context_width_is_not_a_fragment` | window = CTX[1..], in the echo: true, want false |
| m6220 | context 24 -> 16 | same | window = the last 16 units of CTX, in the echo: true, want false |
| m6221 | `< ECHO_MIN_UNITS` -> `<=` | `sixteen_units_of_context_pass_the_fragment_minimum` | 16 <= 16: false, want true |
| m6222 | `< ECHO_MIN_UNITS` -> `< ECHO_MIN_UNITS - 1` | `fifteen_units_of_context_fail_the_fragment_minimum` | 15 < 15 is false, the needle is in the echo: true, want false |

Not covered: the host-level section (QF 131-172) needs the session actor; the echo-fragment rule is exercised here only through the pure function.
