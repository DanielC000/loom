# 18ee9e32: logs of the agent-session real-home refusal

Every log ran at the commit in its file name, on judgebox (Linux) through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`). A later round adds to the earlier ones.

| Log | Commit | What |
|---|---|---|
| `check-at-2428d62f2.txt` | `2428d62f2` | `cargo check --locked --workspace`, first |
| `fmt-`, `clippy-`, `xtask-`, `test-at-6e5c3d2f5.txt` | `6e5c3d2f5` (the tip the report names) | `cargo fmt --check`, clippy `-D warnings` over the workspace, `cargo xtask ci`, `cargo test --workspace --no-fail-fast`: all `EXIT=0` |
| `slice-at-620b6dfac.txt` | `620b6dfac` | `judge/runs/ff6a862a/slice.sh` (Rust binary against the TS reference over that card's slice fixture, then the perturbed control, `exit=1` as required): `EXIT=0`. It does not exercise this card (no slice row sets an agent-session marker), so it shows only that nothing else moved |
| `probe-at-620b6dfac.txt` | `620b6dfac` | the real `loom` binary under `env -i` with a fake account home: refused with each marker, with a stamped custom home and through a symlink; the home was absent or empty afterwards; the opt-in booted and claimed the throwaway home |
| `mutant-*-at-620b6dfac.txt`, `mutant-*-at-6e5c3d2f5.txt` | see file | one-line mutants of `mutants.mjs`, each killed (`MUTANT <id> killed`), and the unmutated control (`green`) |

Mutants: `canonical-lexical` (canonicalisation reduced to a lexical resolve: 2 tests red), `check-after-claim` (the check moved below `ClaimHome`: 2 integration tests red, the missing home was created), `marker-dropped` (a marker renamed: round 1 at `620b6dfac` was killed by the message test only, because `each_marker_alone` iterated the constant it mutates; `6e5c3d2f5` pins the three literal names and the mutant is killed by `each_marker_alone` too), `optin-any-value`, `stamp-ignored`, `empty-marker-counts`.

An earlier `fmt` run (`620b6dfac` round 1) printed `$D": command not found` from `leg.sh` and was rerun at the tip; the first chain of legs on `2428d62f2` also showed two clippy errors (an unused `skip` import on Linux and an `expect` in a test helper), fixed in `620b6dfac`.

## Windows runs (hosted `windows-2025`, collected with `--snapshot`)

| Folder | Snapshot | Source | Run | Result |
|---|---|---|---|---|
| `windows-cargo/` | `06d23ff52` | `6e5c3d2f5` | 49473745556 | `EXIT=0`, 15 passed, 0 failed; all 11 `expectTests` present, junction probe `ok` |
| `windows-mcase/` | `9509e81c2` | `fa52a9ab4` = `6e5c3d2f5` + `mutant-windows-case-fold-superseded-r1.patch.txt` (temp-index Lead build) | 49473841724 | `EXIT=101`, 14 passed, 1 failed: `case_does_not_hide_the_real_home_on_windows`: killed |
| `windows-mlex/` | `2c2951655` | `4baf1954b` = `6e5c3d2f5` + `mutant-windows-lexical-superseded-r1.patch.txt` (temp-index Lead build) | 49473933992 | `EXIT=101`, 12 passed, 3 failed: `a_link_to_the_real_home_is_the_real_home`, `a_home_that_does_not_exist_yet_under_a_linked_ancestor_is_still_the_real_home`, `an_8_3_short_name_of_the_real_home_is_the_real_home`: killed |

The Windows job ran the junction, 8.3 and case tests for real (the 8.3 test did not skip: `LOOM_TEST_NO_SKIP=1`). The folders below this line's table are the collected logs.

## Windows real-binary probe, not run

This host does not run `cargo test`. `request-cargo.json` is the cargo request for the Windows job (`expectOses: ["windows"]`, the three Windows-only tests and the junction tests in `expectTests`); `mutant-windows-case-fold-superseded-r1.patch.txt` and `mutant-windows-lexical-superseded-r1.patch.txt` (byte-identical to the round-1 patches of `26e5dd59e`, kept because the round-1 logs cite them; round 2 replaced them with the `-2` patches) are the two Windows mutants to apply to a snapshot's tree (killed means the named Windows-only tests fail). The Windows real-binary probe was not run: building the binary here is a `cargo build`, which the host's running gate rules out (Lead ruling: skip it while the rust-port gate runs). The Windows cargo integration tests (a refused boot creates nothing, leaves an existing home byte-untouched, the opt-in claims the home) stand in for it; the Rust Port Reviewer can ask for the probe after the gate.

## Round 2 (fix round: the account-home lookup, the bare refusal line, the review nits)

Logs in `round2/`, all at `3c1ce87dc` on judgebox, `leg.sh` as above (the first chain of round 2, at `0bc86d084`, failed only `xtask ci` because the `unsafe` and `windows-sys` rules let only `loom-pty` and `loom-git` have them; the lookup moved to `loom_pty::account_home` and that chain was rerun in full):

- `check`, `fmt`, `clippy`, `test` (`LOOM_TEST_NO_SKIP=1`), `xtask` (`xtask check: ok`): all `EXIT=0`.
- `probe`: the real binary under `env -i`; every case stamps a scratch home, so none can reach the account's real home. Each marker is refused with exit 1 and EXACTLY the refusal line on stderr (compared byte for byte), through a symlink too, the home absent or empty afterwards; the opt-in boots and claims the throwaway home. No probe case names the account's real home on purpose: that path is covered by the unit tests with an injected account home and by `check_is_the_refusal_with_the_real_canonicaliser`, which reads the real lookup and writes nothing.
- `slice`: `EXIT=0`, perturbed control `exit=1`.
- Mutants (`mutants.mjs`): control green; killed: `canonical-lexical`, `check-after-claim`, `marker-dropped`, `optin-any-value`, `stamp-ignored`, `empty-marker-counts`, and the new `account-dropped` (the review's miss: only the HOME-derived home protected), `no-failclosed` (no fallback when the lookup fails), `empty-stamp-counts`, `message-drift`.

Windows round 2 is a second request, `request-cargo-2.json`, with three Windows mutant patches (`mutant-windows-case-fold-2`, `-lexical-2`, `-marker-exact`) that replace the round-1 patches; results below once collected.

### Windows round 2 (hosted `windows-2025`; folders `windows-r2-*`)

| Folder | Snapshot | Source | Run | Result |
|---|---|---|---|---|
| `windows-r2-cargo/` | `d79f2b03b` | `3c1ce87dc` | 49484751167 | `EXIT=0`, 21 passed, 0 failed |
| `windows-r2-case-fold-2/` | `c24ec99fd` | `42c22a300` = `3c1ce87dc` + `mutant-windows-case-fold-2.patch` | 49484863319 | `EXIT=101`, 1 failed: `case_does_not_hide_the_real_home_on_windows`: killed |
| `windows-r2-lexical-2/` | `0c3b027c9` | `239b0090b` = `3c1ce87dc` + `mutant-windows-lexical-2.patch` | 49484976003 | `EXIT=101`, 3 failed: the link, the missing-under-linked-ancestor and the 8.3 tests: killed |
| `windows-r2-marker-exact/` | `32e64ca5a` | `b7724b404` = `3c1ce87dc` + `mutant-windows-marker-exact.patch` | 49485083975 | `EXIT=101`, 1 failed: `a_marker_name_in_any_case_counts_on_windows`: killed |

**Honest gap in this round.** `request-cargo-2.json` named `packages: ["loom"]` and expected `account_home::tests::the_account_home_is_an_absolute_existing_directory`, but that test sits in `loom-pty` (the lookup moved there after the request was written), so it NEVER RAN, and a plain `collect --snapshot` refuses all four runs for it. They were collected with `--tree <the provenance's source tree> --request <request-cargo-2.json minus that one expectTests entry, plus sourceTree and sourceTip from the provenance> --expect-os windows`; the job each runner received is the planned one (the testFilter is unchanged). The mutant trees were recomputed here (temp index, patch applied to `3c1ce87dc`) and equal the provenance's source trees. Net: the Windows `GetUserProfileDirectoryW` path was exercised only indirectly (`check_is_the_refusal_with_the_real_canonicaliser` calls it). `request-cargo-3.json` (`packages: ["loom-pty"]`, both `account_home::tests`) is the direct run, and `mutant-windows-account-wrong-dir.patch` makes the Windows lookup answer `C:\`; the new `the_account_home_is_the_directory_the_environment_names` test is what can kill it (the older absolute-existing-directory test would not). Results: below once collected.

`round2/{fmt,clippy,test,xtask}-at-7baa2a9fc.txt`: judgebox, all `EXIT=0`, rerun after the `loom-pty` test change (the two `account_home::tests` ran and passed on Linux; the environment-comparison test is also what `request-cargo-3.json` runs on Windows).

### Windows round 3 (closes the round-2 expectok gap; folders `windows-r3-*`)

| Folder | Snapshot | Source | Run | Result |
|---|---|---|---|---|
| `windows-r3-cargo/` | `07858a030` | `7baa2a9fc` | 49489932910 | `EXIT=0`, 2 passed: both `account_home::tests` ran on Windows (`expectOses: ["windows"]`, `LOOM_TEST_NO_SKIP=1`), so the `GetUserProfileDirectoryW` lookup now has direct Windows evidence |
| `windows-r3-account/` | `8966d4737` | `ffada8830` = `7baa2a9fc` + `mutant-windows-account-wrong-dir.patch` (temp-index Lead build) | 49490041628 | `EXIT=101`, 1 passed, 1 failed: `the_account_home_is_the_directory_the_environment_names` failed; `the_account_home_is_an_absolute_existing_directory` passed, so the environment-comparison test is the one that kills a lookup answering the wrong directory |

Both were collected with a plain `collect --snapshot`, unedited.

## Round 4 (review nits: S2, N4, N2, N3; logs in `round4/`)

Judgebox, `leg.sh` as above: `fmt`, `clippy`, `test` (`LOOM_TEST_NO_SKIP=1`) and `xtask` at `9112e98fc`, all `EXIT=0`; the POSIX test `the_account_home_is_the_passwd_entry_of_the_effective_uid` ran for real there (`id -u`, then `getent passwd`, field 6).

- S2: the POSIX comparison now uses `getent passwd <uid>` instead of the ambient `HOME`; a missing `getent`, an unmapped uid or a failed lookup skips through `test_support::skip` (a failure under `LOOM_TEST_NO_SKIP=1`). The two Windows test bodies of `account_home` are byte-identical to the round-3 ones (now under `#[cfg(windows)]`, with a doc comment that the `USERPROFILE` comparison assumes a non-container runner).
- N4: new `a_trailing_separator_spelling_of_the_real_home_is_the_real_home` and `a_relative_spelling_of_the_real_home_is_the_real_home` (the scratch directory sits under the working directory so a relative path can name it on every host). Seeded bugs, killed on judgebox: `identity-canonical` (no absolutisation) kills the relative test; `raw-text-compare` (the home compared as its exact text) kills both. A `Path` comparison already ignores a trailing separator, so no change of the canonicaliser alone can break the trailing-separator test; `raw-text-compare` is the bug it guards (a first version of that mutant trimmed the separator itself and left the test green: `mutant-raw-text-compare-at-09a58a353.txt` is the corrected one). `account-wrong-dir-unix` (the POSIX lookup answers `/`) is killed by the passwd-entry test only. The unmutated control is green.
- N2 and N3: `docs/boot-order.md` (the refusal has landed) and the decision record's Do-not (agent-session or gate child).

### Windows round 4 (folder `windows-r4-cargo`)

Snapshot `c7107562f`, source `9112e98fc`, run 49496689814, `request-cargo-4.json` (`loom` and `loom-pty`, `expectOses: ["windows"]`, `LOOM_TEST_NO_SKIP=1`): `EXIT=0`, 22 passed, 0 failed, all 16 `expectTests` present (the 6 unlisted `real_home` tests also ok). It covers the round-4 changes on Windows: the trailing-separator and relative spellings, the skip in `check_is_the_refusal_with_the_real_canonicaliser`, and the `loom-pty` dev-dependency. Collected with a plain `collect --snapshot`, unedited. Control only, no mutant this round.
