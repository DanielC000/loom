# Card e4ad20f1: modal detector boundary rows (port of primary 1e660ac9's 7 rows)

Test-only. `crates/loom-engine/src/modal/tests.rs` gains 7 tests from `claude-mid-session-modal-quoted-footer.mjs` (primary `26bfb8e70`): three closing quotes (U+201C, U+2018, U+2019), the echo context width pinned at 24 units (24 held: true, 23 held: false) and the fragment minimum (16 units: true, 15: false). `modal.rs` is unchanged. `prediction.md` was committed (`7c1b76229`) before the first run.

Legs ran on judgebox through `leg.sh`, `gated-run --remote judgebox`, every cargo step `--locked`, on tree tip `e2933db0d` (the tests commit). The Windows leg is the Lead's, from `request-cargo.json`: hosted run 47971157050 on tip `84b8256dd` (source tree `3492eef8d52a82bcb33acc518a7f5cc1a52d8a0f`), collected in `windows/` (`SUMMARY.txt`). Windows and Linux both EXIT=0, 32 passed, 0 failed, and each of the 7 new tests is `ok` once per OS (Lead's count).

| Log | Result |
| --- | --- |
| `fmt.txt` | EXIT=0 |
| `unit.txt` | `cargo test -p loom-engine`, `LOOM_TEST_NO_SKIP=1`: 340 passed, 0 failed, all 7 new tests ok. EXIT=0 |
| `clippy.txt` | `--workspace --all-targets -D warnings`: EXIT=0 |
| `test.txt` | `cargo test --workspace`, `LOOM_TEST_NO_SKIP=1`: 2967 passed, 0 failed. EXIT=0 |
| `xtask.txt` | `cargo xtask ci`: EXIT=0 |
| `mutants.txt` | control green (`modal::tests::` 32 run, 0 failed); m6214 to m6222 all KILLED, 1 failing assertion each |

Kill table (each matches `prediction.md`): m6214/m6215/m6216 killed by `a_closing_left_double_quote_…`/`a_closing_left_single_quote_…`/`a_closing_right_single_quote_…`; m6217 and m6218 by `an_echo_holding_exactly_the_context_width_is_a_fragment`; m6219 and m6220 by `an_echo_one_unit_short_of_the_context_width_is_not_a_fragment`; m6221 by `sixteen_units_of_context_pass_the_fragment_minimum`; m6222 by `fifteen_units_of_context_fail_the_fragment_minimum`.

Not covered: the TS host-level section (needs the session actor); the fragment rule is tested through the pure function only.
