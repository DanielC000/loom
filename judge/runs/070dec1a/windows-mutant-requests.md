# Card 070dec1a: Windows mutant requests

Each mutant is a patch under `mutants/` (committed). For one request, the Lead pushes a snapshot whose tree has ONE patch applied (CRs stripped from `crates/**/*.rs` first, as `leg.sh` does) and sends the request below with the tag and `expectTests` of that row. Killed means `EXIT` is not 0 and an `expectTests` entry is in `failedTests=` at a BEHAVIOURAL assertion (the panic line named in the box log), not a premise line. All requests are `mode: cargo`, `oses: ["windows"]`, `expectOses: ["windows"]`, `packages: ["loom"]`, `testFilter: ["boot::pin_tests::", "shutdown_marker::", "stopping::"]`, `retention_days: 7`.

The Windows-only questions: the `-wal`/`-shm` of the SWAPPED-TO home are what a Windows close would unlink (the path is stored unresolved), so the kill line for m7670, m7674 and m7676 on Windows is the `-wal`/`-shm` assertion inside `assert_left_alone` in `pin_tests.rs` (the text "...: <name> was removed or changed"), never a Linux box-log line (those die at `assert_store_left_open`); and the leaf-lock test `a_lock_file_swapped_for_a_link_to_the_protected_lock_is_refused_before_the_skill_seed` (m3, renamed lock, no `cfg(unix)`) records whether a held lock can be moved aside on Windows (its premise line says so when it cannot, or when a symlink is refused).

| Tag | Patch | expectTests (all `boot::pin_tests::` or `shutdown_marker::tests::`) |
| --- | --- | --- |
| `070dec1a-m7668` | `m7668-guard-ignored-in-write` | `boot::pin_tests::a_stop_after_a_pin_refusal_writes_no_marker`, `shutdown_marker::tests::a_refused_write_touches_no_filesystem_entry_not_even_the_directory` |
| `070dec1a-m7669` | `m7669-marker-verdict-skips-the-pin` | `boot::pin_tests::a_teardown_stop_after_a_swap_to_another_plain_home_writes_no_marker_and_leaves_that_home_alone`, `boot::pin_tests::a_stop_between_two_stages_after_a_swap_writes_no_marker_into_the_swapped_home` |
| `070dec1a-m7670` | `m7670-close-permit-always-allows` | `boot::pin_tests::a_store_closed_after_a_swap_leaves_the_protected_wal_alone_with_no_stop_involved`, `boot::pin_tests::a_refused_stop_after_the_store_opened_does_not_close_the_store` |
| `070dec1a-m7671` | `m7671-marker-written-in-place` | `shutdown_marker::tests::a_hard_link_planted_at_the_marker_is_replaced_and_its_target_is_left_alone` |
| `070dec1a-m7672` | `m7672-directory-created-before-the-guard` | `shutdown_marker::tests::a_refused_write_touches_no_filesystem_entry_not_even_the_directory` |
| `070dec1a-m7673` | `m7673-guard-asked-before-the-write-job` | `shutdown_marker::tests::the_guard_is_asked_when_the_write_runs_not_when_it_is_requested` |
| `070dec1a-m7674` | `m7674-close-permit-reads-only-the-flag` | `boot::pin_tests::a_store_closed_after_a_swap_leaves_the_protected_wal_alone_with_no_stop_involved` |
| `070dec1a-m7675` | `m7675-pin-released-when-the-boot-ends` | `boot::pin_tests::a_teardown_stop_on_an_unswapped_home_writes_the_marker_and_the_close_removes_the_wal`, `boot::pin_tests::a_stop_after_a_clean_boot_writes_the_marker` |
| `070dec1a-m7676` | `m7676-db-thread-closes-despite-a-refusal` | `boot::pin_tests::a_store_closed_after_a_swap_leaves_the_protected_wal_alone_with_no_stop_involved`, `boot::pin_tests::a_refused_stop_after_the_store_opened_does_not_close_the_store` |

The `m7676` patch edits `crates/loom-store/src/db_thread.rs`, so the snapshot must build `loom-store` too (it does, as a dependency of `loom`).
