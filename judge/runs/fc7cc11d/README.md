# fc7cc11d (P8-5 3c-4b-2b-1): the session and credential env a start resolves

Scope and verdicts: `docs/decisions/fc7cc11d-session-and-credential-env.md`; cutover notes: `docs/cutover-notes.md`, "the session and credential env a start resolves". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout); the logs are scrubbed and are the full logs. This Windows host ran only a RAM-gated `cargo check -j 2 --workspace --all-targets --locked` (EXIT=0, scratch output, not committed). The Windows leg is the Lead's: `request-cargo-1.json` (2 filters, 13 `expectTests` with full paths, windows and linux), accepted by `judge/ci/request.mjs`'s `validateRequest`; its run is in the "Windows" section below.

The crates are identical from `bb1865fcb` on (later commits are the cutover note, logs, the spec and the request only).

## Legs

| Log | At | Result |
|---|---|---|
| `fmt-1.txt` | `48679f94a` | EXIT=1: five rustfmt hunks (width 140; applied by hand in `bb1865fcb`); kept as the first red |
| `fmt-2.txt` | `bb1865fcb` | EXIT=0 |
| `clippy-1.txt` | `bb1865fcb` | EXIT=0, `cargo clippy --workspace --all-targets --locked -j 4 -- -D warnings` |
| `test-1.txt` | `bb1865fcb` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 3535 passed, 0 failed; the 13 new tests are in it (`spawn::start_env::tests::` and `credential_sources::tests::`) |
| `xtask-1.txt` | `bb1865fcb` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-1.txt` | `bceeef0dd` | m6591-m6594 first-pass kills (1 run each, with a control of the unmutated tree, ran=1 failed=0), each KILLED by an assertion |
| `mutants-2.txt` | `d15a9c0ec` | m6608 and m6609 KILLED by an assertion, each with a control; **m6607 BAD-SPEC (`old occurs 0 times`: the box archive has CRLF line endings and the spec's multi-line `old` had LF), not a kill**, kept as run |
| `mutants-3.txt` | `b90382cf7` | m6607 KILLED by an assertion with a control, after the spec's `old` was given `\r\n` |

The crates of every row above are those of `67cd21dff`; the commits after it add only this spec, logs and docs.

The EOL guard (`node packages/daemon/test/working-tree-eol-guard.mjs`, output kept in the session scratch) failed on the new files written with LF, `--fix` rewrote them, and the re-run printed `ALL PASS`; `Cargo.lock` is unchanged (`loom-keys` moved from a dev-dependency to a dependency of `loom`, already in the lock).

## Windows (the Lead's run)

`win-w1-1/` holds run 48168608840, collected with `--tree 70348a6b968a68524298183355558fc0c6602f90` (the source tree of the merge object `ab80b229d` = rust-port `030a1411f` + `67cd21dff`): `request-cargo-1.json`, `windows-cargo` EXIT=0 and `linux-cargo` EXIT=0, 13 passed, 0 failed on each, every `expectTests` name ok (`SUMMARY.txt`). That run covers the 13 new tests on Windows (a temp-home store teardown, the key file under a Windows temp home); it ran no mutant, so no mutant below is Windows-confirmed.

`win-w1-ws/` holds run 48168706030, the whole workspace on Windows only, collected with the same `--tree`: `windows-cargo` EXIT=0, 3507 passed, 0 failed, 0 ignored (`SUMMARY.txt`). It is a plain workspace `cargo test`; it ran no mutant either, so the statement above stands: no mutant ran on Windows.

## Mutants (m6591-m6594 and m6607-m6609, `mutants.json`; `cc7649ae/mutate.mjs`)

m6591-m6594 are first-pass kills (1 run each, with a control of the unmutated tree); m6607-m6609 are in the legs table above.

| Id | Mutant | Killing test |
|---|---|---|
| m6591 | a non-string `sessionEnv` value is stringified instead of dropped | `spawn::start_env::tests::session_env_keeps_string_entries_and_drops_the_rest_naming_only_the_key` |
| m6592 | a project-less start reads the credentials of the empty project | `spawn::start_env::tests::a_project_less_start_reads_no_credentials_even_for_an_empty_project_id` |
| m6593 | the credential read is newest-delivered-first | `credential_sources::tests::rows_come_oldest_delivered_first_and_a_tie_breaks_by_id` |
| m6594 | the credential read includes revoked rows | `credential_sources::tests::a_revoked_row_and_another_projects_row_are_not_sources` |
| m6607 | the undeliverable stamp and its event commit in two transactions | `credential_sources::tests::a_failed_append_leaves_the_row_unmarked_and_a_later_call_retries_both_halves` (left `Some(<time>)`, right `None`) |
| m6608 | the stamp drops its `undeliverable_notified_at IS NULL` guard | `credential_sources::tests::a_row_is_marked_once_and_files_exactly_one_event` |
| m6609 | a delivered credential value is logged (`loom-keys`, the success arm) | `spawn::start_env::tests::no_log_line_and_no_debug_carries_a_credential_value` |

## Not covered

These new tests have no mutant and were not shown red on a known-bad version: `a_revoked_credential_a_reserved_name_and_a_corrupt_blob_are_not_delivered`, `delivered_credentials_arrive_decrypted_with_the_newest_rotation_winning` and the async entry. They ran green. The secrecy test is shown red only for a value logged on the resolver's success arm, not for a value in a `Debug` or an error text. A store failure inside the resolver is covered by `loom-keys`' own tests, not here.
