# Card 14015517: the current-plan frame neutraliser on the projection design, Rust sibling of primary `e9e3ed33`

What ships and why: `docs/decisions/14015517-neutralise-loom-frames-on-a-projection-rust.md` (design, crate and Unicode versions, verdicts, divergences) and the `Current-plan kickoff injection` section of `docs/cutover-notes.md`.

Box legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on the test and mutant legs). Platform run: Linux (judgebox) only. The Windows leg is `request-cargo-r2.json` (windows + linux, 16 FULL expectTests; `request-cargo.json` is the superseded first one), which the Lead pushes; until its logs exist, every test here is UNRUN on Windows. On this Windows host only a RAM-gated `cargo check -j 2 -p loom-contract --tests` ran (compiles, no tests).

## Current legs (fix round, gated-run logs written straight into this folder)

Code tip: the commit named in each log's first line (`r3-*`), which is `74a2144bf`, the last commit that changed code or tests (later commits are docs and logs only); Linux (judgebox), `--locked`, nice 10. `r2-fmt.txt` (EXIT=1, rustfmt) and `r2-test.txt` (EXIT=101: one `loom` test, `a_cancel_ends_a_probe_in_flight...`, "the fixture never wrote its pid", on a loaded box; it passed in the identical `r3-test.txt` run and in every earlier test leg; loom-contract's lib tests passed) are the earlier red runs and are kept. `r2-clippy.txt` is a CUT run (my attempt to stop that chain after the fmt red cut it) and ABORTED, not cited. The chain nevertheless went on: `r2-xtask.txt` (EXIT=0) and `r2-mut-a.txt` / `r2-mut-b.txt` (m6951-m6954 all KILLED, EXIT=0) are complete runs on `2e0e4684b`, which differs from the `r3-*` tip only by rustfmt line breaks in two test files; they agree with `r3-*` and are corroboration, with `r3-*` the cited legs.

| Log | What it shows |
| --- | --- |
| `r3-fmt.txt`, `r3-clippy.txt`, `r3-xtask.txt` | EXIT=0 |
| `r3-test.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --no-fail-fast`, EXIT=0. The loom_contract lib tests (389) finished in 45.73 s on the loaded box (35.59 s in the red r2 run), against 1336.67 s (383 tests, gated `g-test.txt` line 1273, the tip before this round) with the exhaustive 17-slot sweep over every code point |
| `r3-mut-a.txt`, `r3-mut-b.txt` | m6951-m6954 each KILLED by a failing assertion with a green control (`ran=1 failed=0`): m6951 (one table entry dropped, the trivial-branch proof) by `every_code_point_is_stripped_and_projected_exactly_as_the_ts_function_does`; m6952 (Mc/Me not marks) and m6953 (no table lookup after NFKD) by `a_mark_of_every_kind_and_a_confusable_found_only_after_nfkd_are_seen_through`; m6954 (ASCII `(` read as opening punctuation) by `text_that_is_not_a_frame_round_trips_byte_for_byte` |

`request-cargo-r2.json` is the refreshed Windows request (16 expectTests, 5 filters); `node judge/runs/14015517/check-request.mjs` ran on this host (RAM-gated) and printed `request ok: 16 expectTests, 5 filters, all selected and all real`. The sweep and corpus tests are not in any mutant verdict. Not run: anything on Windows.

## History (earlier rounds; the `cp` copies are NOT legs)

Code tip `02b62d313` for this table (this is the pre-paste-placeholder code: `ded1252f4` and `db63d74f3` changed code and tests after it, and `2e0e4684b` and `74a2144bf` changed them again). All box legs are Linux (judgebox), `--locked`, nice 10. Every log named in it that is not `g-*` or `r*-` was copied from the scratch dir and is not gated-run evidence.

| Log | Tip | EXIT | What it shows |
| --- | --- | --- | --- |
| `fmt-1.txt` | `ad4404892` | 0 | `cargo fmt --all -- --check` before the later test-only edits |
| `test-1-red.txt` | `ad4404892` | 101 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace`: RED, 2 failed (the corpus and the sweep test), because the corpus held lone surrogates (from `"...😀".split("")`) that serde_json rejects and the helper turned into an empty corpus. Fixed in the generator (it now refuses a lone surrogate) and the helper (it now fails loudly). |
| `test-2.txt` | `0e35bed9c` | 0 | the same leg after the fix: every test ok, including the 14 `current_plan::neutralise::tests` |
| `clippy-1-red.txt` | `0e35bed9c` | 101 | `cargo clippy --workspace --all-targets -D warnings`: RED, one `useless_format` in a new test |
| `fmt-2.txt`, `clippy-2.txt`, `xtask-1.txt`, `test-3.txt` | `02b62d313` | 0 | `cargo fmt --check`, clippy `-D warnings`, `cargo xtask ci` (`xtask ci: ok`), and `LOOM_TEST_NO_SKIP=1 cargo test --workspace --no-fail-fast` on that tip |
| `mutants-1.txt` | `02b62d313` | 0 | m6830-m6837: control green (`ran=25 failed=0`), all 8 KILLED by a failing assertion (panic lines with left/right in the log) |

The log prints only the first three FAILED test names per mutant, so a failing test beyond three is counted (`ran=25 failed=N`) but not named. Against the predictions below: every predicted test that the log names failed. m6830 failed 7 and named 3 (the invisible-char test, the marks-and-blanks test via the soft hyphen in it, and the round-trip test via VS16: the last two were NOT predicted). m6837 also failed the 17-slot sweep, which was not predicted: uppercase-projecting lookalikes (math and fullwidth capitals) need the case-insensitive match. m6831, m6834 and m6835 failed one or two tests the log does not name; the predicted `corpus` and `sweep` tests are among the counted failures but not shown.

Not run: `cargo test` on Windows (the request is `request-cargo-r2.json`), Windows mutant verdicts for m6830-m6837, any scenario (no scenario changed). The new Rust code has no platform-specific path; the one Windows-specific risk is the corpus file's line endings (`.gitattributes` text=auto), which `serde_json` accepts either way.

## Mutants m6830-m6837 (predictions written BEFORE the first mutant run)

Each runs `cargo test -p loom-contract --lib current_plan::` once after a control run of the unmutated tree (green). KILLED needs a failing ASSERTION (a build error is MISBUILT, no tests is NO-TESTS-RAN, neither counts). Tests below are in `current_plan::neutralise::tests` unless noted; `corpus` is `the_rust_neutraliser_reproduces_the_ts_output_on_the_shared_corpus`, `sweep` is `every_code_point_is_treated_in_every_frame_slot_as_the_ts_function_treats_it`.

| Id | Rule mutated | Predicted to fail |
| --- | --- | --- |
| m6830 | strip: only DEL is stripped (no Cf, no Default_Ignorable) | `an_invisible_char_inside_the_opener_is_stripped_and_the_frame_escaped`, `every_ignorable_format_and_del_char_is_stripped_in_a_frame`, `corpus`, `sweep` |
| m6831 | table: the confusable lookup finds nothing | `pixel_identical_confusables_composed_forms_and_a_table_source_that_is_a_mark_are_escaped` (Cyrillic o), `every_confusable_table_source_is_escaped_in_its_target_position`, `the_table_is_ascending_so_the_binary_search_finds_every_source`, `corpus`, `sweep` |
| m6832 | Ps: non-ASCII opening punctuation is tested as the closing category | `a_lookalike_bracket_is_escaped_in_place_never_folded` (U+3010), `corpus`, `sweep` |
| m6833 | blanks: no char is a blank | `combining_marks_and_blanks_between_the_parts_do_not_hide_a_frame`, `corpus`, `sweep` |
| m6834 | NFKD: the fold is skipped | `a_lookalike_bracket_is_escaped_in_place_never_folded` (fullwidth, math bold), `pixel_identical_...` (composed ö, ĺ), `corpus`, `sweep` |
| m6835 | marks: a nonspacing mark is not a mark | `combining_marks_and_blanks_between_the_parts_do_not_hide_a_frame`, `pixel_identical_...` (the diaeresis NFKD leaves behind), `corpus`, `sweep` |
| m6836 | parity: any backslash before the bracket counts as an escape | `the_backslash_run_before_the_bracket_decides_by_parity`, `corpus` |
| m6837 | case: the frame word matches in lower case only | `every_loom_frame_opener_is_prefixed_wherever_it_sits` (`LoOm`, `LOOM`), `corpus` |
| m6904 | paste: the `[Pasted text #` alternative is never matched | `a_forged_paste_placeholder_is_escaped_like_a_loom_frame`, `every_confusable_table_source_is_escaped_in_its_target_position` (the new letters), `corpus`, `sweep` |
| m6905 | paste: the prefix needs no `#` | `text_that_only_resembles_a_paste_placeholder_is_left_alone` (`[Pasted text 3 +348 lines]`, `[Pasted image #1]` is not hit but `[Pasted text +348 lines]` is), `corpus`, `sweep` (the `#` slot) |

## Not covered

- The strip rule is one mutant: its two halves (Cf by category, Default_Ignorable by table) are not mutated separately; the exhaustive sweep and the sweep-vs-TS test cover both, but no mutant proves either half alone.
- The delivery boundaries (nothing calls the resolver yet) are the cards named in the `eae46e99` obligations.

## Final tip db63d74f3 (paste-placeholder port, primary de01afd31)

PROVENANCE WARNING: `fmt-3-red.txt`, `fmt-4.txt`, `clippy-3.txt`, `xtask-2.txt`, `test-4.txt`, `mutants-2-aborted-timeout.txt`, `mutants-3-aborted-timeout.txt` (and the earlier `fmt-1/2`, `test-1-red/2/3`, `clippy-1-red/2`, `xtask-1`, `mutants-1`) are COPIES from the session scratch dir, made with `cp`, not logs written by gated-run into this folder. They are not gated-run evidence and are not cited as legs; only the `g-*` logs below (written by gated-run straight into this folder) are. The two `*-aborted-timeout.txt` files are cut runs and are ABORTED.

`g-mut-a.txt` is a gated-run log of the FIRST final-tip mutant batch with the broad `current_plan::` filter: control green, m6830 and m6831 KILLED, then RUN-TIMEOUT at 5400 s (EXIT=124), so it is a cut run and ABORTED, not cited. The box ran the 17-slot exhaustive sweep test (about 20 minutes under load) in the control and in every mutant. From the next commit each mutant's filter names the cheap test(s) that carry its predicted kill; the sweep and corpus tests are therefore NOT part of any mutant verdict (they ran green in the unmutated test leg).

Final-tip gated-run logs (code identical to `db63d74f3`; the commits from `db63d74f3` up to `3b43e189e` touch only `judge/runs/14015517/`, and `2e0e4684b` and `74a2144bf` changed code afterwards):

| Log | Tip | EXIT | What it shows |
| --- | --- | --- | --- |
| `g-mut-b.txt` | `3a82e37f4` | 0 | each mutant's control green (`ran=1 failed=0`), then m6830, m6831, m6832, m6833, m6834 each KILLED by a failing assertion |
| `g-mut-c.txt` | same | 0 | m6835, m6836, m6837, m6904, m6905 each KILLED (control green); m6904 by `a_forged_paste_placeholder_is_escaped_like_a_loom_frame`, m6905 by `text_that_only_resembles_a_paste_placeholder_is_left_alone` |
| `g-fmt.txt`, `g-clippy.txt`, `g-xtask.txt`, `g-test.txt` | `54ac46eec` | 0 | `cargo fmt --check`, clippy `-D warnings`, `cargo xtask ci`, `LOOM_TEST_NO_SKIP=1 cargo test --workspace` |

Each mutant ran only its named cheap test (the sweep and corpus tests are in no mutant verdict). `g-mut-a.txt` is ABORTED (above). The mutant runs are on `3a82e37f4`, which differs from `54ac46eec` only by files under `judge/runs/14015517/`.

At that round `check-request.mjs` was not run (RAM gate); the Lead ran it, and it ran again in the fix round (see Current legs). Nothing ran on Windows.
