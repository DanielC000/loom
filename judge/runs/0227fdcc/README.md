# 0227fdcc: logs of the whole-path `absolute` card

Every `judgebox` log ran through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (a fresh `git archive` of the named commit, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`). The commit is in the file name (nine hex digits). `node-measurement.txt` is the output of `measure-node-sites.mjs` run on this Windows host (node v22.16.0, RAM-gated); the Rust tests copy their Node values from it.

## Legs

| Log | Commit | Result |
|---|---|---|
| `fmt-at-31d7b474d.txt` | first code commit | RED, 2 rustfmt diffs (fixed by `2e45af866`) |
| `clippy-at-31d7b474d.txt` | first code commit | `EXIT=0` |
| `fmt-/clippy-/test-/xtask-at-2e45af866.txt` | formatted code tip | `EXIT=0` each (test: 64 result lines ok, 0 failed) |
| `m-fmt-/m-clippy-/m-xtask-at-45f716adb.txt` | after the forward merge of `rust-port` `4b891f2c8` (clean, no Cargo.lock or Cargo.toml conflict) | `EXIT=0` each |
| `m-test-at-45f716adb.txt` | same | RED once: `loom-session` `tests/start_with.rs` `an_abandoned_successful_start_releases_its_child_on_a_blocking_thread` (`poll(..).is_pending()` at :570). `loom-session` is untouched by this branch (`git diff ffb24d828 HEAD -- crates/loom-session` is empty) and the test passed at `2e45af866` |
| `m-test2-at-45f716adb.txt` | same commit, rerun | `EXIT=0`, 64 result lines ok, 0 failed. So one red and one green on one sha: an intermittent timing assertion of an unrelated crate, not shown red at the parent, not claimed pre-existing |

The `m-xtask` leg and `m-test2` ran at the same time on the box (the first batch's loop did not stop on the red test); each is nice 10 and RAM-gated by the box.

## Mutants (box, Linux), patches applied by `leg.sh mutant`, run at `2525a106d`

| Patch | Change | Killed by (assertion) |
|---|---|---|
| `mutant-a-absolute-without-fold.patch` | `norm_for_compare` calls `std::path::absolute` | `worktree_identity::tests::posix::separators_dots_and_a_trailing_slash_do_not_change_the_key` (`/a/x/../b/`) |
| `mutant-b-original-folded-components.patch` | `folded_components` back to `absolute` + pop | `inject::target::tests::a_dot_dot_at_the_root_stays_at_the_root_as_path_relative_resolves_it` |
| `mutant-c-absolute-without-fold.patch` | `literal_repo_path_key` calls `absolute` | `commondir::tests::the_literal_key_drops_trailing_separators_and_dot_segments_and_never_touches_the_filesystem` (:27) |
| `mutant-e1-original-web-dist-absolute.patch` | `web_dist` back to `absolute` | `discover::tests::the_web_override_is_resolved_and_the_asset_override_is_kept_as_given` |
| `mutant-f-absolute-without-fold.patch` | `resolve_repo_root` calls `absolute` | `deploy_staleness::tests::a_configured_root_has_its_dots_folded_like_path_resolve` |
| `mutant-pred-ignores-the-platform.patch` | `aliases_on_windows` loses its `cfg!(windows)` guard | `loom-fspath` `tests::a_trailing_dot_or_space_is_an_ordinary_name_off_windows` |

Windows-only kills (the refusal and the trailing-dot string rules are invisible on Linux) are in two trees, each a patch over the final tip, `git apply --ignore-whitespace judge/runs/0227fdcc/windows-mutants-N.patch`:

- `windows-mutants-1.patch`: A, B and C back to `absolute`, D1 (vault guard without the refusal), E1 (`web_serves` without it), E2 (`SkillStore::new` never aliased), F (`resolve_repo_root` without it). Request `windows-cargo-request-mutants-1.json`, 7 distinct killing tests, each in its own crate or module.
- `windows-mutants-2.patch`: C-empty (no empty guard), D2 (vault root through `absolute`), and the predicate with its device-prefix exemption removed. Request `windows-cargo-request-mutants-2.json`. D1 and D2 are in separate trees because one test kills both.

The clean Windows request is `windows-cargo-request.json` (8 filters, 11 expected tests).

## Round 2 (RPR 0c4e3156), logs `r2-*`

Code tip of the round: `8898d8b71`; `7ec4fef69` adds only patches, requests and logs (`git diff 8898d8b71 7ec4fef69 -- crates xtask Cargo.lock` is empty), so the fmt and clippy logs at `8898d8b71` and the test and xtask logs at `7ec4fef69` describe the same code. One box leg ran at a time.

| Log | Result |
|---|---|
| `r2-fmt-at-ea90fbec1.txt` | RED: one over-long assertion (fixed in `8898d8b71`) |
| `r2-fmt-at-8898d8b71.txt`, `r2-clippy-at-8898d8b71.txt` | `EXIT=0` |
| `r2-test-at-7ec4fef69.txt`, `r2-xtask-at-7ec4fef69.txt` | `EXIT=0` (64 result lines ok, 0 failed) |

New or changed Linux mutants, run at `7ec4fef69` (each ends `MUTANT … killed`):

| Patch | Change | Killed by |
|---|---|---|
| `mutant-a-absolute-without-fold.patch` (re-based) | `norm_for_compare` calls `absolute` | `worktree_identity::tests::posix::separators_dots_and_a_trailing_slash_do_not_change_the_key`, `/a/x/../b/` |
| `mutant-b-original-folded-components.patch` (re-based) | `folded_components` back to `absolute` + pop | `inject::target::tests::a_dot_dot_at_the_root_stays_at_the_root_as_path_relative_resolves_it` |
| `mutant-b-empty-no-guard.patch` (new) | `is_worktree_cwd` without the empty guard | `inject::target::tests::an_empty_worktrees_directory_or_cwd_is_never_a_worktree_cwd_on_any_platform`, "an empty worktrees directory holds nothing" |
| `mutant-d2-root-through-absolute.patch` (new) | the vault root through `std::path::absolute` | `vault_guard::tests::a_dot_dot_in_the_vault_root_is_folded_lexically_before_a_link_is_followed`, `left: None right: Some("hello\n")` |

The C, E1, F and predicate mutants of round 1 (`mutant-{c,e1,f,pred}-at-2525a106d.txt`) stand: `git diff 45f716adb 7ec4fef69` over `loom-fspath`, `commondir.rs` and `deploy_staleness/source.rs` is empty, and `discover.rs` changed only in a test assertion.

E2 is now `bundled_root() -> Option<&Path>`; its mutant (`SkillStore::new` never aliased) is a Windows kill in `windows-mutants-1.patch`. A-empty (the identity-key guard removed) cannot fail on Linux (`resolve("")` is `""` there), so it is a Windows kill in `windows-mutants-2.patch`, with C-empty, D2 and the predicate mutant; B-empty is in that tree too, as well as a Linux kill above. Requests: `windows-cargo-request.json` (13 expected tests), `windows-cargo-request-mutants-1.json` (7), `windows-cargo-request-mutants-2.json` (6), tags `-r2`. Every Windows assertion that could print a runner path is an `assert!(.., "msg")`.

## Windows r1 (hosted windows-2025, collected by the Lead's snapshots, code tip `e46ace72e`)

`win-r1-clean/` (run 49722681455), `win-r1-mutants-1/` (49722681767), `win-r1-mutants-2/` (49722681304). CLEAN r1 was RED at two premise gates: Win32 strips a trailing DOT from any segment but a trailing SPACE only from the final one, so the premises `sub /deep.md` and `repo /.git` (an intermediate space) were wrong, not the code. Because the premise line failed first, three kills were NOT shown in r1: deploy_staleness (F) and vault_guard (D1) in mutants-1, vault_guard (D2) in mutants-2. Shown in r1: discover (E1) at `discover.rs:203`, worktree_identity (A), target (B), seed (E2), both commondir tests (C), the fspath predicate, the setup-host paths predicate, and C-empty. The round-2 tests split each spelling by what `std` does: a dot (any segment) and a final space are refusal rows with a positive-first `std::fs` premise; an intermediate space is a parity row whose premise asserts `std` finds nothing. The residual that `aliases_on_windows` also refuses an intermediate space is named in the decision record. r2 Windows runs replace these.

## Windows r2 (hosted windows-2025, code tip `b2466473a`)

`win-r2-clean/` (run 49728297335, snapshot `85035684e7fd`): `EXIT=0`, 67 tests passed, 0 failed (13 expected tests all present). `win-r2-mutants-1/` (49728297528, snapshot `ade661780f30`): `EXIT=101`, 8 failed, among them every expected kill (deploy_staleness, discover, worktree_identity, vault_guard, inject::target, seed, both commondir tests). `win-r2-mutants-2/` (49728297695, snapshot `aa57948fc6f3`): `EXIT=101`, 6 failed, all six expected kills (identity empty key, fspath predicate, setup-host paths predicate, vault_guard D2, target empty guard, commondir empty key). Each kill is at a refusal or assertion line, no premise gate is red.

## Round 3 (code tip `7208664c6`)

Linux box legs: `r3-fmt-at-7208664c6.txt` and `r3-clippy-at-7208664c6.txt` `EXIT=0`; `r3-xtask-at-7208664c6.txt` `EXIT=0`. The test leg ran three times at the same commit: `r3-test-…` RED on one `real_home::tests::physical::posix` lock test (`the_canonical_form_is_the_directory_the_daemon_locks_and_puts_its_database_in`, `HomeLocked`), `r3b-test-…` RED on a different one of that module (`a_symlink_dotdot_spelling_contends_with_the_plain_home_it_names_lexically`, 78 s against 23 s, a loaded box), `r3c-test-…` `EXIT=0` (64 result lines ok, 0 failed, `an_empty_vault_root_serves_nothing` ok). The diff from `b2466473a` touches nothing in `real_home`, and r2 at `7ec4fef69` was green, but the flake was NOT reproduced red at the parent, so it is named as an unattributed load-dependent flake, not a pre-existing failure. Changes: the vault guard refuses an empty root itself, the Windows fs test gains the FINAL-segment dot and space refusal rows (`stat` too), `discover.rs` assertions no longer print paths, the identity-key wording says "the working directory's". The empty-root mutant lives in `windows-mutants-1.patch`, not `-2`: with D2 (root through `std::path::absolute`) applied, `absolute("")` is an error, so the guard's removal is masked there. Neither it nor D1 is killable on Linux (`resolve("")` is `""` there and `aliases_on_windows` is false). Requests carry tag `-r3`: `windows-cargo-request.json` 15 expected tests, `-mutants-1` 9, `-mutants-2` 6.

## Windows r3 (the certifying run)

Ran on a merge object of `rust-port` `d7a55580e` and the card tip `d1b23ac62` (the branch is behind `2886c540`; no file overlap). `win-r3-clean/` (run 49737216557, snapshot `fc69c2a982f7`): `EXIT=0`, 69 passed, 0 failed, all 15 expected tests present, including the final-segment and empty-root vault tests. `win-r3-mutants-1/` (snapshot `d37d7585e920`): `EXIT=101`, 10 failed, every mutant killed at a refusal or assertion line (the empty-root guard at `vault_guard/tests.rs:341`, the final segment at `:330`). `win-r3-mutants-2/` (snapshot `0ba6714f855e`): `EXIT=101`, 6 failed, all killed. The r3 mutants-2 tree was built from the `git apply -C1` application of `windows-mutants-2.patch`, because the `worktree_identity.rs` hunk context predated the comment rewording; the hunks are identical to the refreshed patch, which now passes `git apply --check --ignore-whitespace` at `d1b23ac62`.

## Not covered

Clippy never lints the `#[cfg(windows)]` tests: it ran on Linux only, so they were type-checked by `cargo check` on this host and run by the Windows request. The `canonicalize`-only sites and `vault_guard::tree`'s `read_dir` are a follow-up card.
