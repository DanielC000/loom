# Card 964ca6a4: loom-engine's mid-session modal detector (P8-4)

Code: `crates/loom-engine/src/modal.rs` (tests in `modal/tests.rs`), plus `dialog::question_end` (the compound-max helper the classifier needs) and two fixture loaders in `corpus.rs`. TS: `packages/daemon/src/pty/host.ts` 1621-1696 and 1712-1716, `detectMidSessionModal` / `classifySpecificModal` / `modalDismissedBy`.

`prediction.md` was committed (`904c1649b`) before the first test run. Legs ran on judgebox through `leg.sh`, `gated-run --remote judgebox`, every cargo step `--locked`. The Windows leg is the Lead's: `request-cargo.json`.

| Log | Tree | Result |
| --- | --- | --- |
| `fmt-1.txt` | `73182dc92` | RED: rustfmt layout in the new tests and one missing space in `modal.rs` (fixed in `0558e0e61`). |
| `unit-1.txt` | `73182dc92` | `cargo test -p loom-engine`, `LOOM_TEST_NO_SKIP=1`, 322 passed, 0 failed, EXIT=0. All 15 `modal::tests` and `dialog::tests::a_question_ends_at_the_later_of_its_patterns` passed at the first run, with the predicted values. |
| `fmt-2.txt`, `clippy-2.txt`, `test-2.txt`, `xtask-2.txt` | `0558e0e61` | fmt, `clippy --workspace --all-targets -D warnings`, `cargo test --workspace` (`LOOM_TEST_NO_SKIP=1`), `cargo xtask ci`: all EXIT=0. |
| `mutants-2.txt` | `0558e0e61` | Controls green (`modal::tests` 15/15, `dialog::tests` 7/7). m6114 to m6132 (19 mutants): all KILLED by a failing assertion; the file sha is verified restored after each. m6133 unused. |

Kill table (the test that failed; every one matches the prediction except where noted):

| Mutant | Failing test(s) |
| --- | --- |
| m6114 tail cap | `the_tail_is_capped_at_three_thousand_code_units` (H14), `stale_and_quoted_frames_are_not_modals` (MH 77) |
| m6115 no erase cut | `only_a_full_screen_erase_resets_the_frame`, `stale_and_quoted_frames_are_not_modals` (MH 78) |
| m6116 `3J` not a reset | `only_a_full_screen_erase_resets_the_frame` (H7) |
| m6117 echo never removed | `the_sessions_own_echoed_prompt_is_not_matched`, `the_echo_is_removed_from_sixteen_code_units` |
| m6118 echo minimum 17 | `the_echo_is_removed_from_sixteen_code_units` (the 16-unit row) |
| m6119 no stale-box check | `stale_and_quoted_frames_are_not_modals` (MH 68) |
| m6120 generic name classified | `live_modals_are_named` (MH 59) and 6 more |
| m6121 stale/live swapped | `option_rows_count_as_structure_and_a_box_after_the_last_of_it_is_stale` (H4) and 4 more |
| m6122 quoted still named | `bare_question_text_with_the_live_chrome_after_it_is_quoted` (H1), `the_real_trust_dialog_and_its_quoted_reply` (WT 32-33) |
| m6123 question end is the min | round 1: `dialog::tests::a_question_ends_at_the_later_of_its_patterns` only. Round 1 called it "equivalent at the detector level", which was wrong: workspace-trust has two question wordings, so its end is the later of two patterns. Round 2 adds `modal::tests::a_trust_question_ends_at_the_later_of_its_two_wordings` and the mutant is killed there too (see below) |
| m6124 footer after if either half is | `bare_question_text_with_the_live_chrome_after_it_is_quoted` (H3) |
| m6125 chrome never checked | H1 to H3 and the real quoted reply |
| m6126 footer needs only cancel | `ordinary_output_and_half_footers_are_not_modals` (MH 67) |
| m6127 no `choose` hint | `the_last_footer_and_every_hint_wording_count` (H9) |
| m6128 box without footer is not dismissal | `dismissal_is_a_composer_box_after_the_last_footer` (H20) |
| m6129 first cancel hint | `the_last_footer_and_every_hint_wording_count` (H6) |
| m6130 structure ends at the min | `option_rows_count_as_structure_and_a_box_after_the_last_of_it_is_stale` (H5) |
| m6131 no footer still names a modal | 9 tests (MH 65 and more) |
| m6132 every dialog has option rows | `the_trust_file_shapes` (WT 50-53). Prediction miss: I predicted WT 48-49; the bare-text rows without chrome stay live under this mutant, only the with-chrome rows (50-53) flip |

## Final round (Rust Port Reviewer 66cf05a6 on `3087f4654`, and the 961ef636 fold-in)

`prediction-r2.md` was committed (`cb92c03e1`) before the first run of the new tests. All new tests were green at their first run (`unit-3.txt`, 333 passed). Windows leg of the previous tip: `windows-r1/` (collected from run 47888621759, tree `1618340fb`: Windows 318 passed, Linux 322 passed). The fresh Windows legs for this round are `request-cargo-r2.json` and `request-cargo-r2b.json` (the 16 + 11 tests, split by the 16 per file limit).

Changes:
- `detect_mid_session_modal` takes `echo_turn_open` as its third argument. New `is_quoted_footer` and `footer_is_own_echo_fragment` (961ef636): a footer is quoted only when the character right after it is `"` `'` a backtick or a curly quote, or, while the own prompt's turn is open, when the footer and the 24 units before it are a substring of the echo. A quoted footer reaches the specific classifier as no footer and yields no `unknown-modal`. No idle-chrome rule (removed upstream). The reference copy of `host.ts` in this tree predates 961ef636, so the TS was read from the primary repo at `dd9df9037` (`isQuotedFooter`, `footerIsOwnEchoFragment`, `detectMidSessionModal`) together with `claude-mid-session-modal-quoted-footer.mjs`.
- New rows: both trust wordings (reviewer's oracle), the footer's later half, the last enter hint across wordings, the last composer box, QF 60-68, 88-91, 98-100, 103-104, 107, 111-116, and `workspace-trust-dialog-signature.mjs` 19-22 and 24-25 (in `dialog/tests.rs`). QF 119-121 are the same assertions as MH 70-73, already rows. Not ported: QF 131-172, the host-level section (needs the P8-5 actor).
- One `@decision 20ff76de` anchor in `modal.rs`.

| Log | Commit | Result |
| --- | --- | --- |
| `fmt-3.txt` | `97adc4584` | RED: three layout diffs in the new tests (fixed). |
| `unit-3.txt` | `97adc4584` | `cargo test -p loom-engine`, 333 passed, EXIT=0. |
| `fmt-4.txt`, `clippy-4.txt`, `test-4.txt`, `xtask-4.txt` | `b1a7a3157` | fmt, clippy `-D warnings`, `cargo test --workspace` (`LOOM_TEST_NO_SKIP=1`), `cargo xtask ci`: all EXIT=0. |
| `mutants-4.txt` | `b1a7a3157` | Controls green (modal::tests 25/25; every unit test 333/333 for m6123). All KILLED except m6117, BAD-SPEC (its old text now occurs twice). |
| `mutants-5.txt` | `948630539` | m6117 respecified: KILLED, control green. |

New kills (predicted failing test, all as predicted unless noted):

| Mutant | Failing test(s) |
| --- | --- |
| m6123 (rerun, filter widened to every unit test) | `a_trust_question_ends_at_the_later_of_its_two_wordings` and the dialog test |
| m6133 footer ends at the cancel half only | `the_footer_ends_at_its_later_half`; also `the_footer_takes_the_last_enter_hint_across_wordings` |
| m6150 first enter hint | `the_footer_takes_the_last_enter_hint_across_wordings` |
| m6151 first composer box | `dismissal_reads_the_last_box` |
| m6152 (spare id, used as the wiring mutant: the final name ignores a quoted footer) | `a_footer_inside_quotes_or_the_own_prompt_is_not_a_modal` (row A), `a_footer_chunk_landing_mid_render_...`, `a_quoted_footer_gives_the_specific_classifier_no_footer` |
| m6153 quote read before the footer | `only_a_closing_quote_right_after_the_footer_quotes_it`, `a_footer_inside_quotes_or_the_own_prompt_is_not_a_modal`. Prediction miss: I predicted row A (the worker window with its closing quote) would fail. It survives, because the window has an opening quote before the footer too; the first failing assertion in that test is QF 62 (`tests.rs:358`, the cut window with the turn closed) |
| m6154 no right curly double quote | `only_a_closing_quote_right_after_the_footer_quotes_it` |
| m6155 fragment ignores the open turn | `a_footer_chunk_landing_mid_render_...`, `a_footer_inside_quotes_or_the_own_prompt_is_not_a_modal` |
| m6156 no minimum context | `a_footer_that_continues_the_own_prompt_is_a_fragment_of_it` |
| m6157 fragment window from 0 | `a_footer_chunk_landing_mid_render_...` |
| m6158 quoted footer still classified | `a_quoted_footer_gives_the_specific_classifier_no_footer` |

Used ids: m6133, m6150, m6151, m6152 (as the wiring mutant, not a control; the control is the unmutated run `mutate.mjs` makes per filter), m6153 to m6158. m6117's spec changed, its kill is `mutants-5.txt`.

Windows legs of this round, tip `c72f8e22d` (source tree `e21038ef02c576c5d58f1e4e5a520b4b3d52a740`; its `crates/` and `Cargo.lock` are byte-identical to `b1a7a3157`, the tree the box legs ran on), collected byte-identical: `windows-r2/` (run 47907473119, `request-cargo-r2.json`) and `windows-r2b/` (run 47907579587, `request-cargo-r2b.json`). Each run: Windows 329 passed, Linux 333 passed, 0 failed, EXIT=0. All 27 expectTests (16 + 11) read `... ok` on both OSes (counted with an exact-line match per test name: r2 16 of 16 on Windows and on Linux, r2b 11 of 11 on both).

Known divergence, recorded in `docs/cutover-notes.md`, no code change (contrived). The 3000-unit cut can bisect a surrogate pair, leaving a lone low surrogate at the start of the tail. Rust's `String::from_utf16_lossy` (`text16.rs:9`) maps it to U+FFFD, which `collapse_boot` keeps (`screen.rs:9`); TS keeps the lone surrogate. A valid echo that starts with a real U+FFFD then matches in Rust's `remove_all` but not in TS's `flat.split(echo)`: Rust can return `None` where TS returns `unknown-modal`. The echo-fragment window diverges the same way when the footer starts fewer than 24 units into the frame. The concrete input (derived by hand, not executed) is in the cutover notes.

Decision 20ff76de: KEEP, and the 961ef636 additions are carried into `docs/decisions/20ff76de-mid-session-modal-hold.md` (section "Quoted footer"). Verdict per guard: the quote rule (closing quote only, no idle chrome, a quoted footer reaches the classifier as no footer) KEEP, ported as `is_quoted_footer`; the echo-fragment rule bounded to the open turn KEEP, ported as `footer_is_own_echo_fragment` and the `echo_turn_open` argument; "do not release an engaged hold on a screen settle" and "do not treat idle chrome as evidence or widen the quote rule into a length or window rule" KEEP (nothing in `modal.rs` does either; the hold is the actor's). The named residuals (an unquoted quote, a chunk cut before its closing quote, a real modal followed by a closing quote) are accepted as in TS.

## Round 1 notes

What the checks do not cover: the 14 corpus rows and the hand rows have no TS value (the TS corpus oracle `expected.json` has no mid-session entry), so a shared misreading of the TS would pass both; the TS host-layer assertions (MH 87-448) need the P8-5 actor; `question_end` returning `None` for a name whose patterns are all absent maps to a live verdict, where the TS has `q = -1`, but the name comes from the same text so the case cannot occur.
