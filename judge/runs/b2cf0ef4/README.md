# Card b2cf0ef4: stamp the first-run marker when the first-run launch is suppressed

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's. Code tip of the legs marked FINAL: `b1f76719f` (later commits change only these logs and the README).

| Log | Tip | What it shows |
| --- | --- | --- |
| `fmt-1.txt` | `c9a14419f` | RED: one import out of order and one `let ... else` not formatted. Fixed in a new commit. |
| `fmt-2.txt` | `d48c09344` | `cargo fmt --all -- --check`: EXIT=0. |
| `unit-1.txt` | `d48c09344` | `-p loom -p loom-store`, filter `first`: the 3 `boot_order` tests and the `first_run::tests` pass, 0 failed. |
| `clippy-1.txt` | `d48c09344` | `cargo clippy --workspace --all-targets --locked -- -D warnings`: EXIT=0. |
| `test-1-without-no-skip.txt` | `d48c09344` | the test leg before `leg.sh` passed `LOOM_TEST_NO_SKIP=1` to the box: EXIT=0, kept for the record, not the DoD run. |
| `test-2.txt` | `b1f76719f` FINAL | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`: 2386 passed, 0 failed, EXIT=0. |
| `xtask-1.txt` | `b1f76719f` FINAL | `cargo --locked xtask ci`: EXIT=0. |
| `mutants.json` | | The 8 crate-local mutants `m5750` to `m5757`. |
| `mutants-1.txt` | `b1f76719f` FINAL | Both controls ran with 0 failed (3 and 6 tests); all 8 KILLED by assertion. |
| `scenarios-linux-1.txt` | `b1f76719f` FINAL | `db-first-run-launch-is-suppressed-but-still-spends-the-install-s-one-attempt`, filtered by id, the Rust binary built in-tree: 1/1 green, 3 checks. |

## Fix round 1 (review of `efcbb036f`), final code tip `fe817aaff`

Each log from here on starts with a `COMMAND:` line naming the exact command and env (`LOOM_TEST_NO_SKIP=1` included).

| Log | What it shows |
| --- | --- |
| `fmt-3.txt` | `cargo fmt --all -- --check`: EXIT=0. |
| `clippy-2.txt` | `cargo clippy --workspace --all-targets --locked -- -D warnings`: EXIT=0. |
| `test-3.txt` | `LOOM_TEST_NO_SKIP=1 cargo test -p loom-store -p loom --locked --no-fail-fast`: 807 passed, 0 failed. |
| `mutants-2.txt` | Both controls ran with 0 failed (3 and 8 tests); `m5750` to `m5759` all KILLED. |

New tests: `first_run::tests::a_renamed_platform_role_operator_is_found_by_the_resolver_on_a_non_dev_install_only` (kills `m5758`, the resolver called as if dev) and `first_run::tests::an_empty_marker_does_not_close_the_gate` (kills `m5759`, `is_some_and(!empty)` to `is_some()`).

## What changed

Rust had no first-run step at all, so a suppressed first boot launched nothing and stamped nothing. `Step::FirstRun` (after `WriteLoopbackSecret`, before `Serve`) now runs the gate of `maybeAutoLaunchSetup` (marker unset, no ordinary project, an operator agent) and, with `LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1`, stamps `setup.firstRunLaunched`. A flag-off boot stamps nothing and starts nothing: there is no session service until P8-5, and stamping without a launch would spend a real install's one attempt for nothing.

## Mutants (green control, each killed by assertion)

| Id | Mutation | First failing test |
| --- | --- | --- |
| `m5750` | a suppressed boot does not stamp | `a_suppressed_first_boot_spends_the_attempt_and_a_flag_off_boot_keeps_it` |
| `m5751` | a flag-off boot stamps anyway | `a_flag_off_first_boot_stamps_nothing_and_asks_for_the_launch` |
| `m5752` | an ordinary project does not close the gate | `first_run::tests::an_ordinary_project_closes_the_gate_but_an_archived_or_reserved_one_does_not` |
| `m5753` | a set marker is ignored | `first_run::tests::a_set_marker_wins_over_everything` |
| `m5754` | the reserved homes count as projects | `first_run::tests::a_reserved_home_with_its_operator_is_ready_on_both_dev_states` |
| `m5755` | the name fallback is gone | `first_run::tests::a_reserved_home_with_its_operator_is_ready_on_both_dev_states` |
| `m5756` | an archived home is a home | `first_run::tests::an_archived_home_is_no_home` |
| `m5757` | the stamp is empty | `first_run::tests::the_stamp_is_a_parseable_time_under_the_marker_key` |

## Not covered

- The flag-off launch and its stamp-first ordering: P8-5 (`docs/port-order.md`). Scenarios that stay on P8-5: `db-first-run-launch-starts-the-lead-once-and-never-again-after-a-restart-or-deleting-every-project` and the second half of `db-first-run-launch-needs-an-install-with-no-ordinary-project`; neither was run here.
- Windows: not run by this card (no cargo on this host); the Lead runs it.
