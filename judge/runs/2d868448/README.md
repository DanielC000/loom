# Evidence index, card 2d868448 (P8-2 card 7, round A: loom-skills store, seed, provenance, node-diff3 port, permission widening, fs_guard and the twelve `/api/skills` routes)

Round B (session injection, readopt, the permission strip) is card 6e5ffcfe and is not built here. Every box leg ran on judgebox through `box.sh` and `legs.sh` (source = `git archive` of the named sha, LF; every log prints the archive's own commit id and, for mutants, the tree hashes before and after), scrubbed by `gated-run.mjs`. **Platform runs: Linux (judgebox) on every leg here; Windows only on the pre-fix tree `cf283cd6d` (the Lead's run, collected below), NOT on the fix-round tip.**

## Fix round after the RPR 32d3b07c (tip legs in `r16/` on `e9260af0f`; `r15/` is the earlier commit's clippy and test, kept as history)

| Leg | Log | Result |
| --- | --- | --- |
| fmt | `r16/fmt.txt` | **RED, not a pass**: its first `EXIT=` line is 1 (`cargo fmt --check` diffs in `skills_routes.rs` and `merge/tests.rs`; the second `EXIT=0` is the wrapper's). Kept as history. The first `EXIT=` line of `r16/clippy.txt`, `test.txt` and `xtask.txt` was checked the same way and is 0 in each; `slice.txt` (`SLICE-EXIT=0`, `CONTROL-EXIT=1`), `judge.txt` (`JUDGE-EXIT=0`) and `mutants.txt` print their own verdict lines |
| clippy `--workspace --all-targets -D warnings`, `cargo xtask ci` (`--locked`) | `r16/clippy.txt`, `xtask.txt` | EXIT=0 each, on `e9260af0f` (the fmt layout was not yet applied there; clippy does not check it) |
| `cargo test --workspace --no-fail-fast` | `r16/test.txt` | 1379 passed, 0 failed |
| mutants `sk04 sk05 sk18 sk32 sk34 sk46`-`sk55` | `r16/mutants.txt` | control green, tree hashes identical before and after; sk04, sk05, sk18, sk46-sk55 KILLED; sk32 and sk34 SURVIVED (the argued-equivalent pair, scoped below) |
| REST differential | `r16/slice.txt` | 123 rows all RAW-EQUAL, control exits 1 |
| 14 skills scenarios | `r16/judge.txt` | 14/14 green, 286 checks. `r16/judge-badargs.txt` is my first attempt, which passed no scenario ids (a shell quoting slip in my driver script); kept, not cited |
| Windows run of the pre-fix tree | `windows-cf283cd6d/` | `collect.mjs --tree 1107dc0e...`: windows-cargo EXIT=0, 546 passed, 0 failed, junction=ok. The tree that ran is the Lead's trial merge `c236c61ae` (tree `1107dc0e...`), which holds the same crate sources as `cf283cd6d`; it does NOT contain any fix-round code |
| Windows run of the FINAL tip | `windows-final/` | `collect.mjs --tree 53b563d3...`, run 47607999311 on the Lead's trial merge `3717c79a4` (`3cb4620bd` onto rust-port, tree `53b563d38...`): windows-cargo EXIT=0, 612 passed, 0 failed, junction=ok, dirSymlink=ok, for loom-skills, loom-gateway and loom. Ten expected tests ok, among them the two exclusion tests (`store::tests::a_store_call_waits_while_another_holds_the_lock_and_runs_once_it_is_released`, `skills_routes::tests::a_put_waits_while_the_store_lock_is_held_and_completes_once_it_is_released`) and the two link-at-skills (D17) tests (`seed::tests::a_link_at_the_skills_or_the_base_directory_fails_the_seed_naming_the_path_and_the_reason`, `boot_order::a_link_at_the_skills_directory_fails_the_boot_naming_the_path_and_the_reason`); I confirmed those four in the log, the other six expected names are the Lead's list. This closes the earlier "Windows tests unrun on the final tip" gap |
| Windows runs of the fix tip, two jobs | `windows-fix-sk/` (run 47605420250: 16 expected tests, 92 passed, 0 failed) and `windows-fix-gw/` (run 47605420259: 5 expected tests, 556 passed, 0 failed) | `collect.mjs --tree 60ef4487...`, junction=ok, dirSymlink=ok. The tree that ran is the Lead's trial merge `c3f6dcd3c` of `3f05e72e6` onto rust-port. It predates the commits after `3f05e72e6` (the exclusion tests, the link error text, the rustfmt layout) |

## Second fix round (the fix-range re-review of `3f05e72e6`: fmt red, the deterministic exclusion test, the link-at-skills boot failure; legs in `r18/` on `7f12729c5`)

| Leg (all `--locked`, source sha printed in each log) | Log | Result |
| --- | --- | --- |
| fmt, clippy `-D warnings`, `cargo xtask ci` | `r18/fmt.txt`, `clippy.txt`, `xtask.txt` | first `EXIT=` line 0 in each |
| `cargo test --workspace --no-fail-fast` | `r18/test.txt` | 1383 passed, 0 failed (includes the three tests above) |
| mutants `sk46 sk47 sk56 sk57 sk58`, control green, tree hashes equal before and after | `r18/mutants.txt` | all 5 KILLED, each by its own named test (1 test failed in each run); sk56 and sk57 are the deterministic exclusion tests, which do not depend on a race |

`r17/` (on `88bcb844a`) is history: `r17/fmt.txt` first `EXIT=` 0, but my new gateway test did not compile (a borrowed temporary), so `r17/clippy.txt`, `test.txt` and `xtask.txt` are RED (EXIT 101, 101, 1) and its mutants run stopped at a failed control; fixed in `7f12729c5`. The skills differential and the 14 scenarios were not re-run after this round: only test code, the `GuardError::Link` text and docs changed, and the `r16` runs stand for the production paths they exercised (the route 500 text for a link changed; no differential row exercises a link).

Added: `store::tests::a_store_call_waits_while_another_holds_the_lock_and_runs_once_it_is_released` and `skills_routes::tests::a_put_waits_while_the_store_lock_is_held_and_completes_once_it_is_released` (a thread parked on a channel holds the lock; the call must NOT finish within 300 ms, then must finish after the release; mutants `sk56`, `sk57`), `seed::tests::a_link_at_the_skills_or_the_base_directory_fails_the_seed_naming_the_path_and_the_reason` and `loom boot_order::a_link_at_the_skills_directory_fails_the_boot_naming_the_path_and_the_reason` (D17; mutant `sk58`). `r17/fmtfix.txt` is the box's own `cargo fmt --all` on `ba9d16cd1`; its patch (three files) was applied by running `cargo fmt --all` here, and the changed lines are identical to the patch's. The `r17` result rows are in the section above them once the legs finish: see `r17/*.txt`.

New mutants (spec `mutants.json`, now 55): `sk46` the lock not taken (killed by `store::tests::concurrent_human_writes_under_the_store_lock_all_end_stamped_human`), `sk47` the routes without the lock (`skills_routes::tests::concurrent_puts_of_many_skills_each_end_stamped_human`), `sk48` the retire's base delete outside the guard (`seed::tests::retiring_never_deletes_a_base_snapshot_through_a_skill_base_that_is_a_link`), `sk49` only a bare reparse attribute is a link (`fs_guard::tests::any_reparse_point_is_a_link_...`), `sk50`/`sk51` a swallowed fresh-seed copy or base write (the two `..._is_an_error_and_not_a_warning` seed tests), `sk52` a recursive delete that empties a nested link's target (`fs_guard::tests::a_recursive_delete_of_a_directory_holding_a_nested_link_...`), `sk53` the exact-binary number text, `sk54` and `sk55` an LCS bound off by one (only `merge::tests::a_long_real_document_merges_as_node_diff3_merges_it` was run, so the long vectors alone kill both). The two lock mutants were each killed in the one run; the race is timing-dependent, so a green without the lock is possible in principle and I ran each once.

**sk32/sk34, scoped.** The equivalence argument holds for symlinks and junctions (name-surrogate reparse tags: `is_symlink` true, `is_dir` false). It does NOT hold for a non-surrogate reparse point (cloud-file placeholder, deduplicated file): `is_link` counts it as a link (D14) while `FileType::is_symlink` does not, so there sk34's second check is not redundant (it skips real placeholder files in a copy) and sk32's order matters. Unrun: needs Windows with such a file.

**Every mutating `std::fs` call in `loom-skills` and `skills_routes.rs`** (grep `fs::(write|copy|remove_*|rename|create_*|File::create|OpenOptions)` and `std::fs` over `crates/loom-skills/src/*.rs` and `crates/loom-gateway/src/skills_routes.rs`, tests excluded; the same grep finds the known `fs::write` in `testing.rs`, so the pattern works): all are in `fs_guard.rs`: `create_dir_all` (write_atomic parent, `create_dir`, `copy_tree`), `fs::write` and `fs::rename` of the tmp file (write_atomic, under `guarded`, a link at the tmp path refused), `remove_file`/`remove_dir`/`remove_dir_all` (`remove_tree`, parents `guarded`, a link leaf removed as the link), `fs::rename` of a directory or the corrupt provenance file (`rename`, both ends `guarded`), `fs::copy` (`copy_tree`, destination `guarded`, links in the source skipped). The two that were outside it, the retire's base delete and the provenance rename-aside, now go through it. `skills_routes.rs` has no filesystem call; `boot.rs` creates the fixed home directories only. Reads (`read`, `read_dir`, `metadata`, `File::open`) follow links, as the reference does.

**Known gaps.** The rename-aside crash points of `skills-bundled-name-collision-repro` (the on-disk state at each interruption of the three-step move) are not covered; only the dangling-stamp point is. The P8-5 permission-scan card (`skills/permission-scan.ts`, not round B) must re-port `frontmatterReadIncomplete` with its open-fence-line and U+FFFD checks, and `isScannedPermissionField` (removed here as dead code, in `cf283cd6d`). Windows on the final tip is covered by `windows-final/` (row above); a non-surrogate reparse point (cloud-file or dedup file) is still untested on Windows.

## Merged tip legs (round r14, on `fe1faf696`: `rust-port` merged in, every cargo step `--locked`)

`rust-port` moved by five commits (presets and archive routes among them). The merge conflicted in `remote_tier.rs` and `cutover-notes.md`; both were resolved keeping both sides' rows and every section. The merge also left the five skills and archive Tier-1 reads in `PORTED` AND `UNPORTED`, which `r13/test.txt` shows red (`remote_tier::tests::every_tier_one_row_is_a_registered_route_or_a_named_unported_one_and_never_both`, "a row is named twice"); `fe1faf696` removes them from `UNPORTED`. `r13/` is therefore the pre-fix merge and is NOT cited as a pass.

| Leg | Log | Result |
| --- | --- | --- |
| Cargo.lock | `r14/lock.txt` | a NON-locked `cargo check -p loom-skills` changed nothing (no diff printed), then `cargo metadata --locked` EXIT=0; the lock is what cargo and the merge produce |
| fmt | `r14/fmt.txt` | EXIT=0 |
| clippy `--workspace --all-targets -D warnings` | `r14/clippy.txt` | EXIT=0 |
| `cargo test --workspace --no-fail-fast` | `r14/test.txt` | 1369 passed, 0 failed |
| `cargo xtask ci` | `r14/xtask.txt` | EXIT=0 |
| new test `permission_widening::tests::every_measured_loader_shape_still_fails_closed_with_the_reference_vectors` | `r14/mutants.txt` | red against a known-bad version: `sk44` (a value opening with `&`, `*` or `!` is not recognised) KILLED, 2 tests failed; `sk45` (flow-mapping keys never labelled) KILLED, 2 tests failed; control 11/0 |
| REST differential | `r14/slice.txt` | 123 rows all RAW-EQUAL, control exits 1 |
| 14 skills scenarios | `r14/judge.txt` | 14/14 green, 286 checks |
| 5 sweeps, filtered | `r14/sweeps.txt` | 0/5 green, 39 checks: the same verdicts and check count as at the parent (`r11/sweeps-parent.txt`) and as before the merge (`r10/sweeps.txt`) |

**Sweeps and skills routes.** The five sweeps run against the Rust target, where unported routes make them red by construction. Whether any check naming a skills route fails: the run flags are `--bail`, `--filter`, `--jobs`, `--list`, `--scenario-id`, `--shard`, `--coverage` and others, none prints the whole failing list, and the logs cut each list (`got ["GET /api/orchestration/status -> 403", ...`). In the text that IS printed, `/api/skills` occurs 0 times in `r14/sweeps.txt` and 0 times in `r10/sweeps.txt` (`grep -c`; the same grep finds `/api/orchestration/status` there, so the pattern shape works). That does not prove absence in the cut part. What does bear on it: the Rust tier tests assert that both skills reads are Tier 1 and registered (`remote_tier::tests::...` and `tier::tests::the_table_is_exactly_the_routes_registered...`), and all twelve skills routes are in the tier table with their tiers. So: no skills route is seen failing; it is not proven that none does.

## Pre-merge tip legs (round r12, sha in each log's `# source sha` line; HEAD `9e42b108d`)

| Leg | Log | Result |
| --- | --- | --- |
| fmt | `r12/fmt.txt` | EXIT=0 |
| clippy `--workspace --all-targets -D warnings` | `r12/clippy.txt` | EXIT=0 |
| `cargo test --workspace --no-fail-fast` | `r12/test.txt` | EXIT=0, 1260 passed, 0 failed (includes `diff3::tests::the_port_answers_what_node_diff3_answers_on_every_generated_vector`: 412 region and 108 merge vectors generated by node-diff3 itself, `gen-diff3-vectors.mjs`) |
| `cargo xtask ci` | `r12/xtask.txt` | EXIT=0 |
| Cargo.lock | `r1/lock.txt` | cargo generated the `loom-skills` entries (non-locked `cargo check -p loom-skills`); the file is byte-identical to the predecessor's hand-written one (blob `d02f06a6e55b`, sha256 `1e8615a3...`), `cargo metadata --locked` EXIT=0 |
| REST differential, reference TS vs Rust, synthetic assets, 3 boots | `r9/slice.txt` | 123 rows, all RAW-EQUAL (status and raw body); control with one candidate row perturbed exits 1. Run at `905ef6394`; the code after it changed only rustfmt layout, records and test code |
| 14 skills scenarios on the Rust binary (`judge/port-steps.json` P8-2, names containing "skill", minus `released-skills-views`) | `r9/judge.txt` | 14/14 green, 286 checks |
| sweeps, filtered | `r10/sweeps.txt` (tip), `r11/sweeps-parent.txt` (parent `7d8f11852`) | 5/5 RED at BOTH, 39 checks each; same red set. NOT caused by this card, shown red at the parent. Not shown: that the failing check LISTS are identical (the logs truncate them) |

Earlier rounds kept as history, not cited as passes: `r2/` (first compile: clippy `result_large_err`), `r4/`, `r5/` (tier-table test rows missing: red then fixed), `r6/`, `r8/` (first slice: the D4 body differed, see cutover-notes D4), `r9/` fmt (patch applied after), `r10/fmt.txt` and `r11/fmt.txt` (EXIT=1: rustfmt layout of three test and route edits, fixed in `9e42b108d`).

## Crate-local mutants (spec `mutants.json`, 55 mutants; the sections below describe sk01-sk43, the fix round above sk46-sk55; sk44 and sk45 are in r14; `r7/mutants.txt`, `r8/mutants.txt`, `r10/mutants.txt`)

Controls ran every module's tests unmutated first (14, 16, 10, 9, 6, 7 and 12 tests, 0 failed); tree hashes identical before and after each run. First run (r7): sk01-sk37, 34 KILLED; SURVIVED sk12, sk22, sk32, sk34. Round r8: sk12 and sk22 KILLED after a test was added or strengthened (see below). r10: sk38-sk43 all 6 KILLED. **Final: 41 of 43 KILLED, 2 SURVIVE (sk32, sk34), argued equivalent below.**

| Checkpoint id (round A) | Meaning | Mine | Verdict |
| --- | --- | --- | --- |
| sk01 | a customized skill advances at boot | sk01 (the customized check removed, not inverted) | KILLED, 3 tests |
| sk02 | customized compares raw text | sk22 (`Versions::customized`, also used by the SKILL.md path) | survived first; KILLED after `a_line_ending_only_difference_in_a_reference_file_is_neither_customized_nor_an_update` was added |
| sk03 | adopt writes the base before the stamp | sk12 | survived first (the old retry assertion was satisfied by the reference file's own update flag); KILLED after the assertion read the SKILL.md base |
| sk04 | adopt skips the pristine extra files | sk38 (was missing, added) | KILLED, 2 tests |
| sk05 | seed overwrites an existing SKILL.md | sk05 | KILLED, 4 tests |
| sk06 | retire ignores base equality | sk03, sk04 (a missing base proves pristine) | KILLED |
| sk07 | retire ignores `bundled` | sk02 | KILLED |
| sk08 | retire derives from "no asset" | sk39 (was missing, added) | KILLED |
| sk09 | the extra-file advance gated per skill | sk40 (was missing, added); sk26 drops the customized gate per file | KILLED |
| sk10 | reset skips the per-file base re-sync | sk41 (was missing, added) | KILLED |
| sk17 | rename-aside gated on something other than the provenance stamp | sk07 (an unstamped collision is moved), sk08, sk10 | KILLED |
| sk18 | salvage recovers human or ambiguous names | sk42 (was missing, added) | KILLED |
| sk19 | `fs_guard` follows a link | sk28 (a link component not refused), sk29 (a link at the tmp path), sk33 (a parent link no longer stops a delete) | KILLED; sk32 and sk34 survive |
| sk20 | membership check replaced by a sanitiser | sk27 (any path is tracked) | KILLED |
| sk21 | publish not gated on dev | sk43 (was missing, added; in `loom-gateway`) | KILLED |
| sk22 | file-resolve skips the shippedHash check | sk15 | KILLED |

sk11-sk16, sk23, sk24 of the checkpoint are round B. My sk11, sk13, sk14, sk16-sk21, sk23-sk25, sk29-sk31, sk35-sk37 are extra and all KILLED.

**sk32 (the link-leaf arm of `remove_tree` moved after the directory arm) and sk34 (the redundant `is_link_path` in `copy_tree` removed) are argued equivalent, not killed.** `remove_tree` reads `symlink_metadata`, which never follows: for a symlink or a junction `is_dir()` is false, so the directory arm cannot take a link whichever arm is first. `copy_tree` skips on `DirEntry::file_type().is_symlink()` first, and a link entry is neither `is_dir()` nor `is_file()` from that call, so the second check changes nothing. The Windows claim underneath is that Rust's `FileType::is_symlink()` is true for a junction (a mount-point reparse tag) and `is_dir()` is then false. It is UNVERIFIED here. The tests that fail if it is wrong, for the Lead's `expectTests` (full paths): `fs_guard::tests::a_directory_link_inside_a_root_is_refused_for_a_write_and_never_followed`, `fs_guard::tests::a_recursive_delete_never_descends_a_link_and_removes_the_link_itself_when_it_is_the_leaf`, `fs_guard::tests::a_parent_that_is_a_link_stops_a_delete_below_it`, `fs_guard::tests::a_copy_skips_a_link_in_the_source_and_leaves_an_existing_file_when_it_may_not_overwrite`, `fs_guard::tests::the_walk_lists_regular_files_with_slash_paths_and_never_follows_a_directory_link`, `store::tests::a_write_into_a_skill_directory_that_is_a_link_is_refused_and_the_target_untouched` (all `loom_skills`) and `skills_routes::tests::a_write_that_would_follow_a_link_out_of_the_store_is_refused_not_followed` (`loom_gateway`). These use `testing::link_dir` (a real `mklink /J` on Windows). Also Windows-only: `fs_guard::tests::a_windows_device_name_and_a_drive_or_backslash_component_are_refused` (D10).

## Scenario-level mutants (spec `mutants-scenarios.json`, m5220-m5232, `r11/mutants-scenarios.txt`)

Each control ran its scenario(s) unmutated (all green) and each mutant rebuilt the binary. 10 of 13 KILLED by a scenario assertion: m5220 (customized advances), m5221 (retire a customized dir), m5222 (retire a still-bundled name), m5224 (seed overwrites), m5225 (reset skips the per-file re-sync), m5226 (adopt skips the extra files), m5227 (stale hash resolves), m5228 (any path tracked), m5229 (publish outside dev), m5230 (adopt leaves the base). **SURVIVED: m5223** (retire derives from the store directory list; no scenario plants a user directory whose base equals its text; crate-local twin sk39 KILLED), **m5231** (reset leaves the old directory; the scenarios never plant an extra user file in the store copy; crate-local twin `sk18` of `mutants.json` KILLED) and **m5232** (the list sorts descending; the scenarios check membership, not order; crate-local twin sk20 KILLED, and the differential compares the order against the reference). These three stay crate-local only.

## Decisions and deviations

D1-D11 and the verdict table are in `docs/cutover-notes.md` (section "loom-skills round A"). D4 and D8 were measured on the reference, not guessed (`r8/slice.txt` shows the first D4 difference; `r9/slice.txt` shows both equal).

## B1 coverage table (no `b1-tests.tsv` edit on this card, by the Lead's ruling; the row recording is the separate mapping card 5ed7a04b, see "NOT done" for what it has recorded)

Family-level, not assertion-by-assertion: I did not run the row-notes accounting of each TS test. "Rust" names tests of this tip; "scenario" names a P8-2 judge scenario that passed in `r9/judge.txt`. A kill by the named mutant is in the README above.

| TS bucket test | Covered by |
| --- | --- |
| `skills-adopt-fastforward` | scenario `rest-skill-adopt-fast-forwards-a-never-edited-copy-keeps-a-real-edit-and-reset-recovers-a-copy-behind-both`; Rust `store::tests::adopting_writes_the_text_stamps_human_advances_base_and_the_pristine_reference_file` |
| `skills-autoff-boot` | scenario `skill-boot-advances-a-pristine-bundled-skill-to-the-shipped-text-and-never-an-edited-one`; Rust `seed::tests::a_pristine_skill_advances_to_the_shipped_text_at_boot`, `a_customized_skill_is_never_advanced_at_boot_and_keeps_waiting_for_an_adopt` (sk01, m5220) |
| `skills-customization` | scenario `skills-bundled-edit-and-reset`; Rust `store::tests::a_bundled_skill_reads_customized_and_update_available_across_skill_md_and_its_files`, the merge tests and the 520 node-diff3 vectors |
| `skills-file-diff` | scenario `rest-skill-file-diff-and-file-resolve-...`; Rust `store::tests::the_file_diff_carries_all_three_versions_and_a_hash_and_refuses_anything_untracked`, `resolving_keeps_mine_or_takes_shipped_and_refuses_a_stale_hash_skill_md_and_a_synced_file` |
| `skills-provenance-integrity` | Rust `provenance::tests::*` (corrupt file moved aside, salvage, no write over a corrupt file, prototype-named skill) and `store::tests::an_agent_write_stamps_first_and_lands_no_content_when_the_stamp_fails`, `a_failed_stamp_leaves_the_update_retryable_and_the_content_adopted`. The TS row is a fault-injection test with no scenario; no scenario covers it |
| `skills-publish-drift` | scenario `skill-publish-writes-the-store-text-over-a-bundled-asset-only-and-publish-and-reset-clear-the-drift-flag`; Rust `store::tests::publishing_writes_the_store_text_over_the_asset_only_and_makes_it_the_base` |
| `skills-reference-ff` | scenarios `skill-boot-advances-a-pristine-reference-file-...`, `skill-reset-refreshes-the-base-of-every-file-...`, `skill-adopt-writes-the-resolved-text-...`; Rust `tracked::tests::*` (per-file base, backup once, per-file judging) |
| `skills-retire-orphaned` | scenario `skill-boot-retires-only-a-pristine-retired-bundled-name-...`; Rust `seed::tests::only_a_pristine_allowlisted_name_that_is_no_longer_bundled_is_retired`, `the_seed_never_removes_a_store_directory_that_is_not_bundled` |
| `skills-seed-asset-override`, `skills-seed-asset-override-default` | scenario `skill-boot-seeds-from-the-bundled-assets-by-default-and-from-LOOM_ASSET_SKILLS-when-set-...`. No Rust test of `discover::asset_skills` was written by me; named gap |
| `skills-store-durability` | scenario `skill-boot-refills-a-hollow-skill-directory-and-backfills-...`; Rust `seed::tests::an_existing_skill_md_is_never_overwritten_but_a_new_asset_file_is_backfilled_and_a_hollow_dir_is_reseeded` |
| `skill-permission-widening-detector` | scenario `rest-skill-permission-widening-lists-each-hazard-vector-...`; Rust `permission_widening::tests::*` |
| `skills-bundled-name-collision-repro` | Rust `seed::tests::a_colliding_agent_skill_moves_aside_intact_with_its_stamp_and_the_bundled_one_is_seeded_clean`, `a_human_stamped_or_unstamped_collision_is_never_moved`, `the_rename_aside_picks_a_free_numbered_name_and_never_a_bundled_one`, `a_dangling_agent_stamp_with_no_directory_is_cleared_and_a_failed_clear_skips_the_seed_for_that_boot`. The TS test builds the on-disk state at each interruption point of the three-step move; the Rust tests cover the dangling-stamp point only, so the other crash points are NOT covered |
| `skills-codescape-reconcile`, `skills-codescape-unbundle-retire` | the retire allowlist is covered (above); a codescape-specific store reconcile is not covered and not claimed |
| `skills-conditional`, `skills-e2e`, `skills-inject*` (all), `skills-dead-claim-reclaim-*`, `skills-manifest-prune-dead-sessions`, `skills-released-readopt`, `skills-released-rest`, `skills-capability-bound` | Round B (card `6e5ffcfe`); nothing here covers them |
| `skill-store-staleness`, `skill-assets-git-status` (P8-7), `skill-edit`, `skill-write-permission-refusal` (MCP tools) | other cards, not here |

The eight no-row files, each read in the reference copy:

| File | What it tests | Round A code | Covered |
| --- | --- | --- | --- |
| `skill-issue-tracker-url-sync` | a source-text check that the issue-tracker URL in the bundled platform-lead and setup-assistant skills equals `bugs.url` of `scripts/build-npm-package.mjs` | none (bundled asset text against a release script) | not covered; belongs to the release and assets work |
| `skill-permission-guard` | `permissionGuard.ts`: refuse-at-write and strip-at-injection of an agent-written skill's widening content, plus a dist-module mutant part | `permission_widening` only for the detector it calls | the strip and the refusal are round B and MCP (not ported); the detector half is covered by `permission_widening::tests::*` |
| `skill-permission-scan-createpty-wiring` | the real `createPty` with a substituted `claude`: `disableSkillShellExecution` in settings and the cwd-skill permission scan | none (pty and inject) | not covered; round B and the pty step |
| `skill-permission-vector-text` | the shared `VECTOR_TEXT` labels used by the scan, the guard and the refusal text | the Rust crate has the vector ids only (`detect_permission_widening` returns ids); there is no label table | not covered. The labels belong with the strip and refusal (round B) |
| `skill-permission-widening-guard` | a scan of every bundled asset's `SKILL.md` and `references/**` with the detector, failing the build on any hazard | the detector | the detector and the asset scan are covered: `permission_widening::tests::no_bundled_skill_md_or_reference_file_of_this_repo_widens_permissions` walks `packages/daemon/assets/skills` (every `SKILL.md` and `references/**` file) and fails on any hazard. `scripts/**` and other top-level files are out of scope, as in the reference (corrected by card 5ed7a04b round 2; this row first said no Rust test scans the asset tree) |
| `skill-permission-widening-yaml-shapes` | 13 loader-acceptance shapes and two controls through the detector, exact vector lists | `permission_widening` | it was NOT covered before this round (the Rust tests held fewer shapes and no exact lists). **Covered now** by `permission_widening::tests::every_measured_loader_shape_still_fails_closed_with_the_reference_vectors`, mutants `sk44`, `sk45` |
| `skills-dev-only-retirement-coverage` | a drift check that every name in the release script's `DEV_ONLY_SKILLS` is in `RETIRED_BUNDLED_SKILL_NAMES` or documented | `RETIRED_BUNDLED_SKILL_NAMES` (`seed.rs`) | not covered; the release script is not ported, so the drift check has nothing to compare |
| `sync-claude-skills-manifest-validation` | `scripts/sync-claude-skills.mjs` validating its manifest with `isSafeManifestEntry` from `inject.ts` | none (inject, a dev script) | not covered; round B |

## NOT done, and named

- **Windows run:** done on the final tip (`windows-final/`, see the table at the top); only a non-surrogate reparse point (cloud-file or dedup file) is untested.
- **B1 row recording.** Not done on this card, by the Lead's ruling: no `b1-tests.tsv` or round-file edit here; the coverage table above was the input for the separate mapping card. Its claims are family-level (I did not run the per-assertion row-notes accounting). Card 5ed7a04b round 2 recorded `skills-provenance-integrity` and `skills-bundled-name-collision-repro` per assertion in `b1-fsgit-round16.tsv` (44 of 111 and 31 of 84 sites asserted by named Rust tests; the rest named); the other rows of the table are not recorded.
- `released-skills-views` (`admin-routes.mjs`) is round B; 14 of the 15 skill scenarios were run, not 13.
- The failing check lists of the five sweeps were not compared between the parent and the tip (only the verdicts and check counts, which are equal).
- Reading a skill still follows links, as the reference does; the check-and-use window of `fs_guard` is a named residual (see its module doc).
