# Card e6dcad35 box run, round 2

Round 2 after the review of round 1 (`../e6dcad35-box/`, left unedited).

## What changed since round 1

- The daemon's gateway state is built by `loom::wiring::app_state`, which `main` calls. `NoGateOwedClear` is deleted; every gateway test fixture runs the production `ClearGateOwed`.
- A new test in `crates/loom/tests/boot_order.rs` serves that wiring on a real socket, sends a cadence PATCH and reads the cleared row back.
- `merge_gate_state::get` selects `WHERE project_id = ?1 AND repo_key = ?2`, and the test that "a get never creates a row" now asserts an empty list right after the first `get`.
- Stored columns of the wrong type read like TS `Number(x) || 0` and `!!x`. A valid-JSON `recent_json` that is not an array reads as empty, a deliberate divergence from TS (which throws) recorded in `docs/cutover-notes.md`.
- Unused `Store::merge_gate_state_list` deleted.

## What ran, and on what

- Final source: a fresh `git archive` of committed sha `2e0be0104add3c973f830514fe8b36d2a22cb481` (tree `fafce3b8fe9ffe00d9962d7ced5a58c1337caa6b`) on the judgebox (Linux x86_64). Every log's first line echoes it. `nice -n 10`, `-j 4` for cargo, `MemAvailable >= 6815744 kB` checked in the same command.
- `fmt.txt`, `clippy.txt` (`--workspace --all-targets -- -D warnings`), `test.txt` (`cargo test -j 4 --workspace`: 29 binaries, 917 passed, 0 failed), `xtask.txt` (`cargo xtask check`, run over a `git init` of the archive as in round 1, so its git tree differs from the archive tree).
- `*-attempt*.txt` are the earlier red or superseded runs, kept so the record shows them: `test-attempt1.txt` (sha `c51f819fb`) failed because the corrupt-row test inserted a NULL into a NOT NULL column; `test-attempt2.txt` (sha `0e69af8a6`) failed because it expected a number in a text column to read as absent, but SQLite stores it as text. Both were test mistakes, fixed in `2e0be0104`; no production code changed between them. `fmt-attempt1.txt` and `clippy-attempt1.txt` were green runs on the superseded sha named in their headers.

## Mutants (all RED on the box, `mutants.txt`)

Each mutant's own diff is logged under its `--- diff` heading. Command: `cargo test -j 4 --no-fail-fast -p loom-store -p loom -- merge_gate_state the_daemons_wiring`. Each was reverted with `git checkout`.

| Mutant | Change | Killed by |
|---|---|---|
| R1 | `wiring.rs` serves an inline no-op sink | `the_daemons_wiring_clears_gate_owed_on_a_cadence_patch` (`assert!` at boot_order.rs:163) |
| R2 | `get` inserts a default row on a miss | `a_state_round_trips_and_a_missing_row_reads_as_all_zero` (empty-list assertion) |
| R3 | a REAL column reads as 0 | wrong-type test (`left == right`) |
| R4 | the integer column is read strictly (errors on a REAL) | wrong-type test, by a panic at its `get(..).unwrap()`, not an `assert_eq!` |
| R5 | empty text is truthy | wrong-type test (`left == right`) |
| R6 | `get` ignores the repo key | wrong-type test and the per-repo clear test (`left == right`) |

The round-1 mutants (M1 to M9) were not re-run: nothing they touch changed except the `get` and read paths that R2 to R6 cover.

## About round 1's `mutants.txt`

Its first line is a stray line: the output of the `grep -n` that checked the `--no-fail-fast` edit to the mutant script, which landed in the same log, and it does not log each mutant's diff. It was not edited; this README is the correction. The nine round-1 mutants' diffs are the one-line `perl` substitutions in the round-1 README table.

## Filtering

NUL bytes and CRs stripped; the box home rewritten to `~`, the box user name to `<box-user>`, private IPs and Windows profile paths masked (none remained); every `warning: in the working copy ... CRLF` line dropped. The mutant log keeps only the diff lines, error, panic, assertion, FAILED and test-result lines (`grep`, first 40 per mutant).

## Not covered

- The wiring test proves the served `ClearGateOwed` end to end over a socket, but only through `wiring::app_state`; `main` itself (env read, listener, `serve`) is not run by any test.
- Linux only; no Windows run (host RAM was below the `cargo check` gate).
- A `recent_json` that is valid JSON but not an array has no TS counterpart to compare (TS throws); the Rust behaviour is by decision.
