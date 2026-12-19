# f120b18f: logs of the trailing-dot/space refusal at the canonicalize-only sites

Every `judgebox` log ran through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (a fresh `git archive` of the named commit, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`), one leg at a time. The commit is in the file name (nine hex digits). `node-measurement.txt` is the output of `measure-node-sites.mjs` on the Windows host (node v22.16.0).

## Linux legs (box)

| Log | Commit | Result |
|---|---|---|
| `fmt-at-da4b44e8b.txt` | first code commit | RED, six rustfmt diffs (fixed by `8a5dc498b`) |
| `fmt-/clippy-at-8a5dc498b.txt` | formatted code tip | `EXIT=0` each |
| `test-at-8a5dc498b.txt` | same | RED once: `boot::tests::a_home_swapped_for_a_link_between_the_check_and_the_claim_is_refused_before_any_store_opens` (`boot.rs:504`, "the refused boot released its claim"; 1072 passed, 1 failed). Not shown red at the parent, so NOT called pre-existing |
| `test2-at-8a5dc498b.txt` | same commit, rerun | `EXIT=0`, 64 result lines ok, 0 failed. One red and one green on one sha: an unattributed load-dependent timing failure in the home-lock tests, an area card `4efe2dc4` is changing |
| `xtask-at-8a5dc498b.txt` | same | `EXIT=0` |

`git diff 8a5dc498b 1131e7e5c -- crates xtask Cargo.lock docs` is empty: the later commits add only files under `judge/runs/f120b18f/`.

## Mutants

Every guard calls `aliases_on_windows`, which is false off Windows, so only the fragment-path mutant can be killed on Linux.

| Patch | Change | Killed by |
|---|---|---|
| `mutant-m6-fragment-from-assets-parent.patch` (box, `mutant-m6-at-1131e7e5c.txt`, `MUTANT … killed`) | `InjectEnv::for_home` back to `assets_dir().parent()` | `inject::env::tests::the_production_wiring_finds_the_obsidian_fragment_in_the_package_assets_and_scratches_under_the_home`, `the_fragment_never_follows_the_bundled_skills_override` (env.rs:22 `the override moved the fragment`), `with_no_package_assets_there_is_no_fragment_and_reading_it_fails` |

Windows mutants are patches over the tip, `git apply --ignore-whitespace judge/runs/f120b18f/windows-mutants-N.patch`, one request each (`windows-cargo-request-mutants-N.json`); the clean request is `windows-cargo-request.json`; `validate-requests.mjs` validates all four.

| Tree | Mutants (the guard removed) | Expected killing test |
|---|---|---|
| 1 | `archive_routes` `confined_path` guard | `archive_routes::tests::a_project_id_ending_in_a_dot_or_space_has_no_snapshot_…` (`!exists(.., "proj.", ..)`) |
| 1 | `target::locate` guard | `inject::target::tests::a_cwd_ending_in_a_dot_or_space_is_refused_…` |
| 1 | `vault_guard::walk` guard | `vault_guard::tests::a_vault_root_ending_in_a_dot_or_space_lists_nothing_…` |
| 1 | `canonical_root` existing-ancestor guard | `spawn::canonical_root::tests::a_directory_with_a_trailing_dot_or_space_segment_is_missing_…` |
| 2 | `archive_routes::ids` guard | the same archive test (`ids(.., "proj.")` is empty) |
| 2 | `canonical_root::toplevel` `.git` guard | `spawn::canonical_root::tests::a_dotted_nested_directory_climbs_to_the_enclosing_repository` |
| 3 | `canonical_root::main_checkout_root` `.git` stat guard | `spawn::canonical_root::tests::a_directory_with_a_trailing_dot_or_space_segment_is_missing_…` (the `repo.` row) |

## Windows r1 and the round-2 change

`win-r1-summary.txt` extracts the four hosted runs (clean EXIT 0; m1, m2, m3 each killed their mutants at an assertion). The web mutant SURVIVED: the candidate is built on `canonicalize(root)`, a `\\?\` verbatim path Win32 does not strip, so the web guard was deleted in round 2 and its test is a parity pin (`..._names_no_file_as_the_verbatim_candidate_is_literal`). The final-space rows of the archive and vault tests are refusal rows with a positive `read_dir` premise. Requests carry tag `-r2`.

## Round 2 (code tip `48a2663f5`)

| Log | Result |
|---|---|
| `r2-fmt-at-48a2663f5.txt`, `r2-clippy-at-48a2663f5.txt`, `r2-xtask-at-48a2663f5.txt` | `EXIT=0` each |
| `r2-mutant-m6-at-48a2663f5.txt` | `MUTANT … killed` |
| `r2d-test-at-48a2663f5.txt` | `EXIT=0`, 64 result lines ok, 0 failed |
| `r2-test-`, `r2b-test-`, `r2c-test-at-48a2663f5.txt` | each RED on one home-lock test: `boot::tests::a_home_swapped_for_a_link_between_the_check_and_the_claim_is_refused_before_any_store_opens` (`boot.rs:504`, r2 and r2b) and `real_home::tests::physical::posix::the_canonical_form_is_the_directory_the_daemon_locks_and_puts_its_database_in` (r2c); 1072 passed, 1 failed each |
| `parent-test-`, `parent2-test-`, `parent3-test-at-3a26391b3.txt` | the parent, three runs, all `EXIT=0` |

The home-lock reds are NOT attributed: they hit a different member of the home-lock test family each time (the same family named in `judge/runs/0227fdcc/README.md`), the tip is green once in four runs after the round-2 change (one green at `8a5dc498b` as well), the parent was green in three runs, and the boot path those tests take never reaches this card's `boot.rs` line (it runs before the refusal). The count at the parent is too small to call the family flaky at the parent; this is a named open question, not a claimed pre-existing failure.

## Not covered

`clippy` never lints the `#[cfg(windows)]` tests: they are type-checked by the Windows run only. The Windows legs are requests for the Lead to push; none has run at the time of writing.

## Round 3 (code tip `1995ccee6`; forward-merge `c885bcc7b` of rust-port `9eaebd84c`)

Windows r2 (clean run `49779159687`) was RED on two r2-added premises: `archive_routes/tests.rs:267` and `vault_guard/tests.rs:347` asserted `std::fs::read_dir(<dir>\"x ").is_ok()`. Measured on windows-2025: it is an ERROR, because `read_dir` looks up `<path>\*`, so the trailing space is an intermediate segment for that API and is not stripped. The r1 "parity" label for those read_dir rows was right and the r2 relabel (refusal) was wrong. Round 3 changes, per API:

| r2 premise / label | r3 premise / label |
|---|---|
| archive `ids(.., "proj ")`: `read_dir(..).is_ok()`, "refused" | `read_dir(..).is_err()`, parity with Node |
| vault `tree(spaced_root)`: `read_dir(..).is_ok()`, "refused" | `read_dir(..).is_err()`, parity with Node |
| archive `confined_path(.., "proj ", ..)` | consistent, non-discriminating refusal (the file path has the space as an intermediate segment, which std opens in neither) |

The other final-space rows use `metadata` or `canonicalize` premises and passed on the same Windows run, so they stay refusals. Production code is unchanged, so the r2 mutant kills stand (m1: canonical_root :209 and :225, archive :262, vault :346, skills target :96; m2: canonical_root :225, archive :264; m3: canonical_root :209, each at a dot row).

| Log | Result |
|---|---|
| `r3-fmt-at-c885bcc7b.txt` | RED, one rustfmt diff in the new archive assertion (fixed by `1995ccee6`; kept as the record) |
| `r3-fmt-`, `r3-clippy-`, `r3-xtask-at-1995ccee6.txt` | `EXIT=0` each |
| `r3a-test-`, `r3b-test-`, `r3c-test-at-1995ccee6.txt` | each `EXIT=0`, 64 `test result: ok` lines, 0 failed (the home-lock reds of r2 did not recur after the forward-merge of `4efe2dc4`) |

Windows r3 (`windows-cargo-request-r3.json`, clean only) is GREEN: hosted run `49812224073`, snapshot `5bf1dcf2c461d431409ae982c8ae5a20df67d2f6` of tip `603ae35d9`, collected with `collect.mjs --snapshot` through gated-run into `win-r3/` (log `win-r3-collect.txt`): `windows-cargo EXIT=0`, 28 passed, 0 failed, 0 ignored, and all 7 expected tests `ok` (web parity pin, archive, vault, target, env, both canonical_root). The two r2 REDs (`archive_routes` and `vault_guard` read_dir premises) are green. Not covered: the mutants were not re-run, as production code is unchanged since r2.
