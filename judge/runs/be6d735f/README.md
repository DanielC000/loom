# Card be6d735f: the project list, archive, restore and purge, project links and vault reader routes (P8-2)

Every leg ran on judgebox through `node judge/tools/gated-run.mjs --remote judgebox`, in a FRESH `~/loom-judge/r-be6d735f-<rand>` made from a `git archive` of the committed sha (`git init -q && git add -A`), `nice -n 10`, `-j 4`, `--locked`, MemAvailable at least 6815744 kB. Each log header names the command, the source sha and the tree. The round 1 and 2 box scripts (`leg.sh`, `build.sh`, `slice.sh`, `mut.sh`, and the fix2 wrapper) are not committed: they held box paths. From round 3 on every leg is driven by the committed, path-free `legs.sh` (below). Windows: only `cargo check -j 2 --locked -p loom-gateway -p loom-store --all-targets` was run at that sha (this host, clean). `r1/leg-windows-cargo-check.txt` carries NEITHER the command NOR a source sha (it was written without them) and is not edited: read it as a clean check at some commit between `ee836e073` and `a2e646849`, not as evidence of a given tree; **no Windows `cargo test` ran, so the junction, 8.3 short name, case and `:` cases are an unrun platform.**

## `r1/` (code tip `83a79697d`, tree `df7dacbe4`)

| Log | Result |
| --- | --- |
| `leg-fmt.txt`, `leg-clippy.txt` (`--workspace --all-targets -D warnings`), `leg-xtask.txt`, `leg-build.txt` | `EXIT=0` |
| `leg-test.txt` (`cargo test --workspace --locked`) | `EXIT=0`: loom-gateway 275 unit and 12 integration tests, loom-store 435 |
| `leg-slice.txt` | `slice-compare-projects.mjs`: 123 session-free rows, reference TS daemon against the Rust binary over the same fixture DB, all RAW-EQUAL (status, raw body, and the vault headers). PLANTED: the second fixture project's `vault_path` is pointed at a vault the script builds (with links out, a sibling-prefix directory, a 50 MiB file and one byte over). Not compared by design: a repeated `path` value and the vault write verbs (cutover notes). |
| `leg-mutants-patch-failed.txt` | The first mutant run: every diff `PATCH-FAILED` (the diff paths carried a doubled `a/a/` prefix from `git diff --no-index`), nothing was mutated, the tree was restored. Kept as superseded evidence of that run only. |
| `ABORTED-leg-mutants.txt` | The second mutant run (paths fixed, `-p2`): the host's harness stopped the local runner for memory pressure before it appended its output. Never cited. |

## Mutants: m01 to m32 (32 of 32) KILLED by a failing assertion on Linux (m33 is killed on Windows, m34 on Linux, both below)

Run on judgebox at `83a79697d` (tree `df7dacbe4`), a fresh `git archive` dir, `nice -n 10 cargo test -j 4 --locked <filter> -- --test-threads=4`, MemAvailable at least 6815744 kB, through `gated-run.mjs --remote judgebox`. Each mutant is one `patch -p2 --binary` of its diff onto the pristine file, one targeted test run, then the file restored; the sha256 of every file matched before and after each mutant and the tree hash matched before and after the whole run (`TREE BEFORE`/`TREE AFTER`, no `RESTORE-MISMATCH`). An unmutated control of `project_guard::` (8 tests) and `project_dirs::` ran green first. A mutant counts as killed only when tests RAN (the script reports `NO-TESTS-RAN` and `MISBUILT` otherwise) and at least one failed; none of the 32 was a compile error. What the logs hold, exactly: `r1/leg-mutants.txt` has one verdict line per diff (all 32), then each failing test name and up to four panic/assertion lines. For `m01` to `m24`, `m26`, `m27`, `m29`, `m31`, `m32` that includes the assertion text; for `m25`, `m28` and `m30` only the panic LOCATION and (m30) its message, because their text is on a line the filter did not print. Its `m12` line says SURVIVED (the equivalent first diff, see below); `r1/leg-mutant-m12-rebuilt.txt` holds the rebuilt `m12` kill. The `TREE BEFORE` line there prints two hashes (the index listing, then the contents of every `crates/**/*.rs`) and `TREE AFTER` only the second: the same crate-contents hash on both sides is the restore proof; later scripts print both on both lines.

| Mutant | Verdict | Killing test (first assertion) | Where |
| --- | --- | --- | --- |
| `m01` reserved-not-refused | KILLED | `the_refusals_come_in_the_order_the_routes_answer_them` | `loom-store/src/project_guard/tests.rs:39`: assertion `left == right` failed: reserved beats every later refusal |
| `m02` purge-of-an-unarchived-project | KILLED | `delete_needs_no_archive_but_purge_does` (+1 more) | `loom-store/src/project_guard/tests.rs:76`: assertion `left == right` failed |
| `m03` live-sessions-not-refused | KILLED | `a_starting_session_counts_as_live_and_the_count_is_reported` (+1 more) | `loom-store/src/project_guard/tests.rs:56`: assertion `left == right` failed |
| `m04` archive-checks-the-gate | KILLED | `archive_ignores_the_gate_and_works_on_an_already_archived_project` | `loom-store/src/project_guard/tests.rs:65`: assertion `left == right` failed |
| `m05` gate-ignored | KILLED | `archive_ignores_the_gate_and_works_on_an_already_archived_project` (+1 more) | `loom-store/src/project_guard/tests.rs:68`: assertion `left == right` failed |
| `m06` confirm-name-ignored | KILLED | `act_applies_nothing_when_the_second_check_refuses` (+1 more) | `loom-store/src/project_guard/tests.rs:97`: assertion `left == right` failed |
| `m07` act-deletes-without-the-second-check | KILLED | `act_applies_nothing_when_the_second_check_refuses` | `loom-store/src/project_guard/tests.rs:97`: assertion `left == right` failed |
| `m08` preview-counts-every-projects-tasks | KILLED | `the_preview_names_fifteen_kinds_in_order_and_counts_only_this_project` | `loom-store/src/project_guard/tests.rs:178`: assertion `left == right` failed: one of each, nothing of q's |
| `m09` any-id-is-a-project-segment | KILLED | `a_non_uuid_id_touches_nothing_and_never_calls_the_remover` (+1 more) | `loom-gateway/src/project_dirs/tests.rs:76`: assertion `left == right` failed: ".." |
| `m10` a-clean-failure-is-not-retried | KILLED | `a_clean_failure_is_retried_up_to_three_attempts_and_then_reported` | `loom-gateway/src/project_dirs/tests.rs:100`: assertion `left == right` failed |
| `m11` a-missing-directory-is-a-failure | KILLED | `a_directory_that_is_already_gone_is_removed_as_far_as_the_caller_cares` | `loom-gateway/src/project_dirs/tests.rs:53`: assertion `left == right` failed |
| `m12` measuring-follows-links | KILLED (rebuilt) | `measuring_never_follows_a_link` | `loom-gateway/src/project_dirs/tests.rs:183`: assertion `left == right` failed |
| `m13` a-wedged-removal-is-retried | KILLED | `a_removal_that_does_not_return_is_abandoned_once_and_never_retried` | `loom-gateway/src/project_dirs/tests.rs:137`: assertion `left == right` failed |
| `m14` the-vault-guard-never-canonicalises | KILLED | `a_link_that_leaves_the_vault_is_refused_and_one_that_stays_is_served` (+1 more) | `loom-gateway/src/vault_guard/tests.rs:77`: assertion `left == right` failed: a directory link out of the vault |
| `m15` containment-by-string-prefix | KILLED | `a_path_that_leaves_the_vault_names_nothing` (+2 more) | `loom-gateway/src/vault_guard/tests.rs:45`: assertion `left == right` failed: "../vault-x/secret.txt" |
| `m16` an-absolute-path-is-accepted | KILLED | `a_path_that_leaves_the_vault_names_nothing` | `loom-gateway/src/vault_guard/tests.rs:45`: assertion `left == right` failed: "<path>" |
| `m17` the-vault-root-is-not-canonicalised | KILLED | `a_vault_path_that_is_itself_a_link_serves_its_own_files_only` | `loom-gateway/src/vault_guard/tests.rs:104`: assertion `left == right` failed |
| `m18` raw-without-the-sandbox-csp | KILLED | `raw_serves_the_bytes_with_the_headers_that_keep_a_file_from_running_as_this_origin` | `loom-gateway/src/vault_routes/tests.rs:140`: assertion `left == right` failed: img.png |
| `m19` raw-sandboxes-a-pdf-too | KILLED | `raw_serves_the_bytes_with_the_headers_that_keep_a_file_from_running_as_this_origin` | `loom-gateway/src/vault_routes/tests.rs:140`: assertion `left == right` failed: doc.pdf |
| `m20` raw-active-types-are-not-attachments | KILLED | `raw_serves_the_bytes_with_the_headers_that_keep_a_file_from_running_as_this_origin` | `loom-gateway/src/vault_routes/tests.rs:142`: assertion `left == right` failed: pic.svg |
| `m21` head-opens-the-file | KILLED | `head_does_not_open_the_file` | `loom-gateway/src/vault_routes/tests.rs:207`: assertion `left == right` failed |
| `m22` raw-has-no-size-cap | KILLED | `raw_needs_a_path_refuses_a_directory_and_refuses_a_file_over_the_cap` | `loom-gateway/src/vault_routes/tests.rs:221`: assertion `left == right` failed: GET |
| `m23` raw-without-nosniff | KILLED | `raw_serves_the_bytes_with_the_headers_that_keep_a_file_from_running_as_this_origin` | `loom-gateway/src/vault_routes/tests.rs:139`: assertion `left == right` failed: img.png |
| `m24` a-repeated-path-takes-the-first | KILLED | `a_repeated_path_is_refused_on_both_readers_after_the_project_checks` | `loom-gateway/src/vault_routes/tests.rs:158`: assertion `left == right` failed: file |
| `m25` a-failed-snapshot-does-not-stop-the-delete | KILLED | `a_snapshot_that_cannot_be_taken_refuses_the_delete_and_deletes_nothing` | `loom-gateway/src/project_routes/tests.rs:36`: (see log) |
| `m26` the-second-gate-check-is-skipped | KILLED | `a_gate_that_starts_during_the_snapshot_refuses_with_a_409_and_keeps_the_snapshot` | `loom-gateway/src/project_routes/tests.rs:215`: assertion `left == right` failed: {"ok":true,"backup":"<path>","deleted":{"project":"0f8fa |
| `m27` archive-removes-the-work-directory | KILLED | `archiving_keeps_every_row_and_the_work_directory_and_reports_its_size` | `loom-gateway/src/project_routes/tests.rs:67`: assertion `left == right` failed |
| `m28` a-purge-ignores-the-typed-name | KILLED | `a_purge_needs_an_archived_idle_project_and_the_exact_name` | `loom-gateway/src/project_routes/tests.rs:36`: (see log) |
| `m29` a-delete-leaves-the-directories | KILLED | `a_permanent_delete_snapshots_first_then_removes_every_row_and_both_directories_of_that_project_only` (+1 more) | `loom-gateway/src/project_routes/tests.rs:180`: assertion failed: !r.state.projects.dirs.work.join(P).exists() && |
| `m30` the-list-leaks-the-session-env | KILLED | `the_lists_hold_live_and_archived_projects_apart_and_mask_the_delivered_secrets` | `loom-gateway/src/project_routes/tests.rs:57`: (see log) |
| `m31` an-existing-link-is-created-again | KILLED | `many_requests_for_one_pair_make_exactly_one_link_and_the_rest_are_the_already_linked_400` | `loom-gateway/src/link_routes/tests.rs:102`: assertion `left == right` failed: [(201, Object {"id": String("1981bd5b-db1a-42c6-b11d-55a |
| `m32` a-self-link-is-allowed | KILLED | `an_invalid_pair_is_a_400_with_the_reason_in_the_order_the_checks_run` | `loom-gateway/src/link_routes/tests.rs:71`: assertion `left == right` failed |

Notes on this table:
- `m25` and `m28` panic in the test helper `error()` (`tests.rs:36`, "no error in {body}"). That the refused call answered 200 with the success body was read from the box-side log during the run; the committed log carries only the location, so it is not shown in a committed file. `m30` and `m29` fail plain `assert!`s (`tests.rs:57`, `:180`, `:298`).
- **`m12` as first committed SURVIVED and is an EQUIVALENT mutant, not a test gap.** It deleted the `is_symlink` skip in `measure_blocking`, but `DirEntry::file_type()` does not follow links, so a link is neither a directory nor a file and is skipped anyway. That diff is kept as `mutants/m12-superseded-equivalent-guard-removal.diff.txt`. The replacement `mutants/m12-measuring-follows-links.diff` swaps `entry.file_type()` for `std::fs::metadata(entry.path()).map(|m| m.file_type())`, which follows links; `measuring_never_follows_a_link` fails on it (1008 bytes counted, 8 expected).
- A first run of this loop, with a CR left in the test filter, ran 0 tests and reported every mutant as surviving; it was discarded, never committed, and is not cited. The `leg-mutants-patch-failed.txt` and `ABORTED-leg-mutants.txt` logs are still the earlier, superseded attempts.
- **`m39` and `m40` were rebuilt in round 3.** The round 2 `m39` (a `..` past the root clamped instead of refused, `depth.saturating_sub(1)`) is kept as `mutants/m39-superseded-round2-a-dotdot-past-the-root-is-clamped-not-refused.diff.txt`; `r1/leg-fix2-main.txt` ran it against the round 2 guard, and round 3 replaced it because the guard's rule changed. The round 2 `m40` (lowercase fold disabled) was overwritten in place by the round 3 `m40` (upper-case fold disabled); the round 2 diff is kept as `mutants/m40-superseded-round2-the-tree-order-never-folds-case.diff.txt`.
- The mutant diffs are CRLF (the tree's files are CRLF in the archive), so `patch` needs `--binary`.

## Windows `cargo test`: RAN on GitHub (run 47536996401, below); this host never ran it

The Windows runs are on GitHub (card `3fcfb786`); see "Windows runs" at the end. Added in the follow-up commit `8578eb05f` (on Linux the `cfg(windows)` cases are compiled out, so they ran nowhere; fmt, clippy `-D warnings` and `cargo test -p loom-gateway` on judgebox are green: 277 + 12, `r1/leg-windows-cases.txt`; the first run of that leg, `leg-windows-cases-fmt-red.txt`, was red on a mis-escaped string literal and is kept as history). Guard facts: the guard refuses a `:` in the path on Windows only (`vault_guard.rs` `join_inside`, `cfg!(windows)`; the TS guard had no such refusal, it is a Rust addition); on Linux a `:` is an ordinary filename character and is NOT refused by design, tested by the two `cfg(unix)` cases below. There is NO explicit reserved-device-name refusal, and none is needed: measured on Windows 11 with Rust's own calls, `CON`, `COM1`, `LPT1`, `aux.md`, `con.txt` and `NUL.md` fail at OPEN (error 2), while `NUL` and `sub\NUL` open `\Device\Null` and `GetFinalPathNameByHandleW` then fails (87). So `canonicalize` errors BEFORE the containment check, no device is ever read, and `NUL` does get opened. The device-name cases pin that nothing is served.

**The exact list to pass as `expectTests` (checked against `grep -n "cfg(windows)"` and every `link_dir` user in this crate's tests; the thirteen) to the Windows run (one `module::test` per line; the `cfg(unix)` colon cases are not in it):**

```
vault_guard::tests::an_8_3_short_name_of_a_file_in_the_vault_is_served_and_streams_and_drives_are_refused
vault_guard::tests::a_differently_cased_path_is_served_only_where_the_filesystem_ignores_case
vault_guard::tests::a_stream_suffix_names_nothing_even_when_the_file_it_hangs_on_exists
vault_guard::tests::a_reserved_device_name_names_nothing
vault_guard::tests::a_link_that_leaves_the_vault_is_refused_and_one_that_stays_is_served
vault_guard::tests::a_vault_path_that_is_itself_a_link_serves_its_own_files_only
vault_guard::tests::the_tree_lists_parents_before_children_skips_internals_and_links
vault_guard::tests::the_tree_of_a_windows_vault_lists_case_insensitively
vault_routes::tests::a_stream_suffix_or_a_reserved_device_name_is_a_404_on_both_readers
vault_routes::tests::a_link_that_leaves_the_vault_is_a_404_and_one_that_stays_is_served
project_dirs::tests::a_link_at_the_project_name_is_unlinked_not_followed
project_dirs::tests::a_link_nested_in_the_project_directory_is_unlinked_and_its_target_survives
project_dirs::tests::measuring_never_follows_a_link
```

Every capability skip (a refused `mklink /J` or file symlink, short names off, a root account reading a mode-000 file) goes through one helper, `fixture::skip`: it prints `SKIP: <reason>` and passes, but with `LOOM_TEST_NO_SKIP=1` it panics instead, so the Windows job must set that variable and a skip can never read as `ok`. `fixture::a_skip_passes_by_default_and_fails_when_skips_are_forbidden` pins both branches (Linux, `r1/leg-no-skip.txt`, also a full `loom-gateway --lib` run with the variable set: 278 passed, no skip fired on Linux). Not routed through it: the case-insensitivity branch of `a_differently_cased_path_is_served_only_where_the_filesystem_ignores_case` (a case-sensitive filesystem is a correct Linux outcome that asserts `None`, not a skipped case), and the three `SKIPPED` lines in `web.rs` (another card's tests). Note: a Windows account without the symlink privilege cannot make a FILE symlink, so with the variable set `a_link_that_leaves_the_vault_is_refused_and_one_that_stays_is_served` fails there on that half by design; give the job Developer Mode or run it elevated. The device-name cases assert only that nothing is served; they read nothing, but `NUL` and `sub\NUL` are opened (`\Device\Null`) before `canonicalize` fails on them.

Linux cases for the same guard (ran green on judgebox): `vault_guard::tests::a_colon_is_an_ordinary_filename_character_here_and_names_no_stream` and `vault_routes::tests::a_colon_in_a_name_is_served_where_it_is_an_ordinary_character_and_a_stream_suffix_is_a_404` (status and body).

### Windows-only mutant (`m33` KILLED on Windows by GitHub run 47536996054)

| Mutant | Change | Linux result | Expected to be killed by (Windows) |
| --- | --- | --- | --- |
| `m33` drop-the-colon-refusal | `join_inside` no longer refuses `:` | applies, restored byte-for-byte, COMPILES (`r1/leg-windows-cases.txt`); on Windows (run 47536996054, `gh-win/r3-m33/windows-cargo.txt`): **KILLED**, 26 passed, 3 failed | `a_stream_suffix_names_nothing_even_when_the_file_it_hangs_on_exists`, `a_stream_suffix_or_a_reserved_device_name_is_a_404_on_both_readers` |
| `m34` drop-the-containment-that-refuses-device-names | `resolve` returns `Some(real)` without the `starts_with` check | **KILLED on Linux** (`r1/leg-fix2-main.txt`): `a_link_that_leaves_the_vault_is_refused_and_one_that_stays_is_served` fails at `vault_guard/tests.rs:77` ("a directory link out of the vault", left `Some("sibling")`). It is EQUIVALENT for device names (canonicalize fails first), so it is not a Windows-only mutant. | (none needed) |

`m33` is KILLED on Windows (see "Windows runs"); `m34` is killed on Linux. The current `mutants/m33-*.diff` is the one-line edit in `join_inside` (`if rel.contains('\0') || (cfg!(windows) && rel.contains(':'))` becomes `if rel.contains('\0')`), regenerated against the round-3 source (the earlier diff no longer applied); the Lead built the GitHub m33 tree from that same edit.

## Fix round 2 (reviews on `39fa2de21`)

Code tip `b66cc848f` (code final at `ee836e073`; later commits change only mutant diffs, logs and docs). Every leg on judgebox, fresh `git archive`, `--locked`, `nice 10`, gated-run `--remote`.

| Item | Change | Test | Mutant | Log |
| --- | --- | --- | --- | --- |
| B1 | archive, restore, permanent and link delete read the body first (`api::object_body`) | `project_routes::tests::a_body_the_reference_refuses_is_refused_before_archive_restore_or_a_permanent_delete_acts`, `link_routes::tests::a_body_the_reference_refuses_is_refused_before_a_link_is_deleted` (malformed, empty JSON, text/xml: status and whole body) | m35, m36, m37, m38 KILLED (m37: the delete went through, 200) | `r1/leg-fix2-mutants-m35-m38.txt` |
| M1 | recorded as a deviation (Rust 404, TS 500 with a path) | existing mode-000 raw case | - | cutover-notes |
| M2 | the two r3-serve scenarios belong to this card: `rest-daemon-without-a-web-dist-still-serves-its-api` and `rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json`, PASS against the Rust binary on judgebox (Linux) | scenarios | - | `r1/leg-fix2-judge-slice.txt` |
| 1 | device-name mechanism corrected (see Guard facts); m34 killed on Linux | - | m34 KILLED | `r1/leg-fix2-main.txt` |
| 2 | Windows tree order folds case with an ordinal tie-break | `the_windows_order_folds_case_with_an_ordinal_tie_break_and_the_unix_order_does_not`; Windows: `the_tree_of_a_windows_vault_lists_case_insensitively` | m40 KILLED | `r1/leg-fix2-main.txt` |
| 3 | a `..` above the root is refused lexically | `a_dotdot_that_would_climb_above_the_root_is_refused_before_any_file_is_touched` | m39 KILLED | same |
| 4 | shutdown obligation | - | - | cutover-notes |
| 5 | nested link in a project directory | `project_dirs::tests::a_link_nested_in_the_project_directory_is_unlinked_and_its_target_survives` | none (the remover is `remove_dir_all`) | `r1/leg-fix2-main.txt` (green; skips if no link) |
| 6 | the `questions` frame | `a_delete_that_removed_a_question_tells_the_viewport_and_one_that_removed_none_does_not` | m41 KILLED | same |
| 7 | slice compare: reserved id read from the DB, reference pinned to `defaultDaemonCommand()`, both argv printed, body-only control | 135 rows RAW-EQUAL; control `--perturb-body` exits 1 with a RAW-DIFFER | - | `r1/leg-fix2-judge-slice.txt`; the script is `slice-compare-projects.mjs`, driven box-side by an uncommitted wrapper that holds box paths |
| 8 | expectTests list | see above | - | - |
| 9 | `cargo check -j 2 --locked --tests -p loom-gateway` on this Windows host, RAM-gated (3.1 GB free), compiles the `cfg(windows)` tests for the first time | - | - | `r1/leg-windows-cargo-check.txt` |
| 10, 14 | cutover-notes row 57 fixed; P8-7 `NoGates` obligation | - | - | cutover-notes |
| 12 | nits (Fault on an archive answering deleted, skip helper in the tree test, `ApiError::from_error`, `DB_FILE`, one reused read buffer, `from_static`) | existing tests | - | `r1/leg-fix2-main.txt` |
| 13 | the two stray box files are removed | - | - | - |

`r1/leg-fix2-main.txt` (code at `ee836e073`): fmt exit 0, `clippy --workspace --all-targets -D warnings` exit 0, `cargo test -p loom-gateway -p loom-store`: gateway 284 + 12, store 435, all green. `r1/leg-fix2-first-fmt-red-mutant-loop-empty.txt` is the first run, red on fmt, and its mutant loop was empty (a bad filter); kept as history. Its m35 to m38 reported PATCH-FAILED (the diffs predated `cargo fmt`); they were regenerated and run in `leg-fix2-mutants-m35-m38.txt`. Not covered: Windows `cargo test` (the `cfg(windows)` list above), and `m33`.

## Slice compare, first cut (not committed as a log)

The first slice compare of the first tree differed on 13 rows: `GET /api/project-links` and `GET .../purge-preview` answered 401 (Human tier) where the reference answers 200 (a loopback GET needs no secret); both became `Tier::Public`. The repeated-`path` rows and the PUT row were then removed from the compare as intentional deviations.

## Fix round 3 (the fix-range review of `a2e646849`)

Code at `3e50e4e49170879a1be52769b08a2e34fad5ab57` (box legs: fmt, clippy `-D warnings` and `cargo test -p loom-gateway -p loom-store` all EXIT=0, gateway 285 + 12, store 435; tree hashes before/after the mutants equal); later commits change only docs, logs and this README.

| Item | Change | Test | Mutant | Log |
| --- | --- | --- | --- | --- |
| 1 | The vault guard collapses the WHOLE path lexically and checks only the final result against the root, as TS `browser.ts` 36-37 does: `../<vault-dir>/note.md` and `sub/../../<vault-dir>/note.md` are served (TS 200, Rust was 404); `../<vault-dir>-x/..`, `../../x` and `..` are refused. NUL, `:` on Windows, absolute paths and prefixes stay refused. | `only_the_collapsed_path_has_to_lie_inside_the_root`, `a_path_that_steps_out_of_the_vault_and_back_in_is_served_as_in_ts` (replace the old `a_dotdot_that_would_climb...`); slice rows `out and back in`, `deep out and back in`, `two parents` (TS vs Rust) | m39 (no final containment) KILLED, m43 (an intermediate climb past the root refused again) KILLED, m14 to m17 still KILLED | `r3/leg-mutants-m39-m44.txt` |
| 2 | Windows tree order folds UPPER case per character with an ordinal tie-break (`ß` stays `ß`, not `SS`). | `the_windows_order_folds_case_with_an_ordinal_tie_break_and_the_unix_order_does_not` now also asserts the Win11 order `apple.md, b.md, note.md, UPPER.MD, Zed.md, [x].md, ^c.md, _Index.md, `d.md, ~t.md` | m40 (no fold) KILLED (rebuilt), m44 (lower-case fold, the old bug) KILLED | same |
| 3 | The one production remover is `project_dirs::remove_directory`; `remove_project_dir` and the link tests both go through it (the tests used their own `remove_dir_all`, so the production line was never run; the round 2 claim "no mutant possible" was false). | `a_link_at_the_project_name_is_unlinked_not_followed`, `a_link_nested_in_the_project_directory_is_unlinked_and_its_target_survives` | m42 = X1 (`remove_dir_all(canonicalize(dir)?)`, follows the link and deletes the outside target) KILLED at `project_dirs/tests.rs:156` | same |
| 4 | Legs rerun at the new code with the committed `legs.sh`; the three wrong-header logs and the tree formula are below. | - | - | `r3/leg-*.txt` |
| 5 | Stale contradictions fixed (the m33/m34 heading, the cutover-notes closing sentence, "they open no device"). | - | - | - |
| 6 | Nits: `lib.rs` docs back on `add_project`, `sub\NUL` and `\Device\Null` in the `vault_guard/tests.rs` doc, the pointless `const reserved` removed from the slice script. | - | - | - |
| 7 | Slice repro below; 141 rows RAW-EQUAL (TS vs Rust), including `out and back in` and `deep out and back in` (both 200 on both) and `two parents` (404 on both); the perturbed-body control exits 1. | - | - | `r3/leg-slice.txt` |

Also in round 3: `vault_guard.rs` carried one literal NUL byte inside the `'\0'` of the NUL refusal (an editing script wrote it), which made git treat the file as binary; it is the escape again (`23a1953df`). `r3/leg-hash.txt` and `r3/leg-fmt.txt` were first written for an obsolete archive and committed by accident; the runs at the cited code replaced them. `m34`'s diff header names a Windows-only verdict, so `legs.sh` cannot take its filter; it is not rerun here (its kill is `r1/leg-fix2-main.txt`, unaffected by round 3's code).

### Legs and the tree formula

`legs.sh <sha> <leg> [mutant ids]` (legs `hash`, `fmt`, `clippy`, `test`, `mutants`, `slice`) runs on the box next to the uploaded `src.tar` (`git archive --format=tar <sha>`). It prints `# source sha`, the REAL commit id read from the archive by `git get-tar-commit-id`, and exits 9 when it is not the sha passed in; it echoes every command as `+ <cmd>`, gates on MemAvailable at least 6815744 kB, and runs the unmutated control of each test filter before the mutants and a perturbed-body control after the slice compare. Each leg is `node judge/tools/gated-run.mjs --remote judgebox <log> -- ssh <opts> judgebox "bash $HOME/loom-judge/r-be6d735f-<rand>/legs.sh <sha> <leg>"`.

TREE BEFORE / TREE AFTER are two hashes: (1) sha1 of `git ls-files -s`, (2) sha256 of the sorted per-file sha256 of `crates/**/*.rs`. Equal before and after a mutant run means every file was restored.

### The three logs with a wrong header

`r1/leg-fix2-main.txt`, `r1/leg-fix2-mutants-m35-m38.txt` and `r1/leg-fix2-judge-slice.txt` carry `# source sha: 83a79697d`, a stale constant in an uncommitted wrapper script. They ran the FIXED code of round 2 (`ee836e073`). The logs are not edited; the header is the only wrong thing in them.

### Slice compare, one line

`pnpm install --frozen-lockfile && pnpm build && cargo build -p loom && node judge/runs/be6d735f/slice-compare-projects.mjs --candidate <target/debug/loom>` (no wrapper needed; `--perturb-body` is the control and must exit 1).

### Windows run 47535275544: the nested-link test skipped

`a_link_nested_in_the_project_directory_is_unlinked_and_its_target_survives` hit `LOOM_TEST_NO_SKIP=1` on windows-2025: `fixture::link_dir` passed `<dir>/a/escape` (mixed separators) to `cmd /C mklink /J`, which reads `/a` as an option (`Ungültige Option - "a"`, reproduced by hand on Windows 11; the same call with backslashes creates the junction). `link_dir` now rebuilds both paths from their components on Windows, so every caller gets backslashes; the unix symlink branch is unchanged. Verified only by that hand reproduction and `rustfmt --check`: the `cfg(windows)` line did not compile or run here (no RAM for `cargo check`), the Windows verdict is the next GitHub run. The expectTests list is unchanged.

## Windows runs (GitHub-hosted, raw runner artifacts)

The files under `gh-win/r3-cargo/` and `gh-win/r3-m33/` are the RAW sealed, scrubbed runner artifacts, copied byte for byte and never edited, with the request JSON each run was pushed with. They were NOT passed through `collect.mjs`: card `3fcfb786`'s collector was mid-fix (its review found that `--tree --request` trusts the request file). The Lead checked `expectTests` by exact full-path match. Windows `cargo test` never ran on THIS host.

| Run | What | Result |
| --- | --- | --- |
| `47535275544` (at `a2e646849` + `3fcfb786`'s tooling; collected under `judge/runs/3fcfb786-r2/` on that card's branch) | first Windows run, `LOOM_TEST_NO_SKIP=1` | found the nested-link skip (`mklink /J` with a mixed-separator path), fixed in `6f04c7506` |
| `47536996401` (`gh-win/r3-cargo/`), combined tree `222e1d948e8568f1ded02d6f396d790fd266ce23` = `3fcfb786`'s `86780390f` + `6f04c7506`; `-p loom-gateway -p loom-store`, `--no-fail-fast`, `LOOM_TEST_NO_SKIP=1` | Linux | EXIT=0 (gateway 285 + 12, store 435) |
| same | Windows | EXIT=101: loom-store 435/435 (its first Windows run); loom-gateway 284 passed, 2 failed. **All 13 `expectTests` of the list above ran `ok`; 0 SKIP lines; the links probe says file symlink, directory symlink and junction are all ok.** The 2 failures are rust-port MAINLINE tests, NOT this card's, and belong to card `c605b94c`: `fleet::tests::a_frame_over_the_payload_ceiling_ends_the_connection` and `token_sockets::tests::a_rotation_in_the_same_millisecond_as_the_verified_one_is_still_seen`. |
| `47536996054` (`gh-win/r3-m33/`), m33 tree `24ba49160b4fc51b1a034f3a38698164b5b06245`; Windows, `-p loom-gateway`, filter `vault_guard::` `vault_routes::` | m33 (`:` no longer refused) | EXIT=101, 26 passed, 3 failed: **m33 KILLED on Windows** by `vault_guard::tests::a_stream_suffix_names_nothing_even_when_the_file_it_hangs_on_exists` (`vault_guard/tests.rs:150`, `note.md::$DATA` served: left `Some("hello
")`, right `None`), `vault_guard::tests::an_8_3_short_name_of_a_file_in_the_vault_is_served_and_streams_and_drives_are_refused` (`:140`, same path and values) and `vault_routes::tests::a_stream_suffix_or_a_reserved_device_name_is_a_404_on_both_readers` (`vault_routes/tests.rs:96`, left `(200, {"path":"note.md::$DATA",...})`, right `(404, {"error":"file not found"})`). |

Not covered: the `r3` Windows run is at a combined tree (`3fcfb786`'s tooling plus this branch), not this branch's own tree; the sha of this branch's later docs commits is not what ran.

