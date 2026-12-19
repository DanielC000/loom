# 647839e6: logs of the project path card

Every `judgebox` log ran through `judge/tools/gated-run.mjs --remote judgebox` and `leg.sh` (a fresh `git archive` of the named commit, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1`). The commit is in the file name (nine hex digits). Every Windows folder was collected with `collect.mjs --snapshot <workflow sha>` from a hosted `windows-2025` run the Lead pushed.

The code under test is `52448152f` (the `r5-*` logs). The production code has not changed since `de26df002`; later commits changed tests, requests and docs.

## Current state: the final legs

| Evidence | Result |
|---|---|
| `r5-fmt-at-52448152f.txt`, `r5-clippy-at-52448152f.txt`, `r5-testp-at-52448152f.txt` | `EXIT=0` each (`cargo fmt --check`; `clippy --workspace --all-targets -D warnings`; `cargo test -p loom-setup-host -p loom-fspath`, 84 + 7 passed) |
| `windows-r3-setup/` (snapshot `7621ee669`, run 49682288087, sourceTip `ffda37403`) | GREEN, `EXIT=0`, 80 passed, 0 failed under `LOOM_TEST_NO_SKIP=1`; all 7 expected tests present and `the_alias_rule_follows_node_per_prefix_kind` ran all four rows |
| `windows-r2-fspath/`, `windows-r2-fspath2/` | GREEN: the moved Windows `fspath` tests (5 and 2 passed) |

| Windows round 4 (the `r5` test: reachability judged by `std::fs::metadata`, then real assertions on the probe) | Result |
|---|---|
| `windows-r4-setup/` (snapshot `b385d1926`, run 49684875074, sourceTip `1f2dc3a58`, the tip of the branch before this evidence commit) | GREEN, `EXIT=0`, 80 passed, 0 failed; all 7 expected tests ok, `the_alias_rule_follows_node_per_prefix_kind` included |
| `windows-r4-mutant-d/` (snapshot `e4cd6e1e1`, run 49684874996, mutant commit `6e3618a62` = `mutant-d-prefix-counts-as-a-segment.patch` on `1f2dc3a58`) | MUTANT D KILLED BY ASSERTION, `EXIT=101`, 1 failed: `the_alias_rule_follows_node_per_prefix_kind` panicked at probe/tests.rs:224, "the real repo through the device prefix is a directory to the probe", not a skip. The reachability gate is now `std::fs`, so this test is the regression detector for round 1's CRITICAL (a probe that refuses a real repo under a device prefix) |

The Lead self-reviewed the final round 4 test change (the `std::fs` reachability gate); no independent reviewer saw it. The requests were `windows-cargo-request-r4.json` (the r3 set again) and `windows-cargo-request-r4-mutant-d.json`.

## Mutants

| Patch | Change | Killed by (Windows, round 2 snapshots) |
|---|---|---|
| `mutant-a-whole-path-absolute.patch` | `resolve` calls `std::path::absolute` on the whole path | `resolve_is_node_win32_path_resolve_as_a_string` (paths tests.rs:97), `a_resolved_segment_ending_in_a_dot_or_space…` (:111), `a_windows_alias_of_a_real_repo…` (probe tests.rs:179); on the box, 3 POSIX tests by assertion |
| `mutant-b-alias-never-detected.patch` (the Lead's re-anchored `if true { return false; }`) | `aliases_on_windows` never detects | `a_resolved_segment_ending_in_a_dot_or_space…` (:111), `a_windows_alias_of_a_real_repo…` (probe :179) |
| `mutant-c-probe-checks-the-raw-path.patch` | the probe checks the raw path | `a_dotted_segment_that_folds_away…` (probe :197) only |
| `mutant-d-prefix-counts-as-a-segment.patch` | the prefix counts as a segment | `a_resolved_segment_ending_in_a_dot_or_space…` (paths :124, the device row) |

B, C and D apply on the box and SURVIVE there (`EXIT=1`; `WINDOWS` is false on Linux), so their kills are Windows-only. In the round 2 Windows runs `the_alias_rule_follows_node_per_prefix_kind` also appears as failed in every mutant run; that was the skip-panic of a test bug (below), NOT a kill, and is not counted.

## Windows runs

| Folder | Snapshot | Result |
|---|---|---|
| `windows-r1-setup/` | `9131d24df` | `EXIT=0`, 78 passed |
| `windows-r1-fspath/` | `2ed7dc786` | `EXIT=0`, 5 passed |
| `windows-r1-mutant-a/`, `windows-r1-mutant-b/` | `b2c0a1aa7`, `c3b9f894e` | killed by assertion (5 and 4 tests), on the round 1 tests |
| `windows-r2-setup-RED/` | `d3c1dc649` | RED, 79 passed, 1 failed: `the_alias_rule_follows_node_per_prefix_kind` skipped on "the device spelling … is not reachable". CAUSE, a bug in my test: `real` already ended in `\repo`, so every row probed `repo\repo`. A reachability gate that probes the wrong path skips forever. Fixed by deriving drive and rest from the scratch root |
| `windows-r2-mutant-a/` … `-d/` | `59f62cb60`, `77f73e439`, `f4ebd0678`, `66cca9419` | the kills in the table above |
| `windows-r3-setup/` | `7621ee669` | GREEN, see above |
| `windows-r4-setup/`, `windows-r4-mutant-d/` | `b385d1926`, `e4cd6e1e1` | GREEN; mutant D killed by assertion at probe/tests.rs:224 (see above) |

## Earlier box legs (kept)

`fmt-at-6ff69d9f0.txt`, `clippy2-`, `test-`, `xtask-at-6ff69d9f0.txt` (all `EXIT=0`), `cargo-tree-before.txt` (parent `f6c7e21c3`) and `cargo-tree-after.txt` (`loom-setup-host` gains `loom-fspath`, still no `loom-pty` or `loom-engine`), `mutant-a-at-6ff69d9f0.txt` (killed), `mutant-b-at-6ff69d9f0.txt` (survived on POSIX); the round 2 legs `r2-*-at-de26df002.txt` (fmt, clippy, workspace test, xtask all `EXIT=0`; mutants C and D survived); the round 3 `r3-*` and `r4-*` legs. Red logs kept: `fmt-at-edb57964a.txt` and its siblings (`xtask` red: `setup-host (L1) depends on loom-engine (L2)`), `fmt2-at-de51152cb.txt`, `clippy-at-7acbff4fb.txt`. The very first fmt run, at `54f8e63cc`, was red on one probe.rs line; its log was not kept.

## The fspath split (`a50875261`), not a pure move

`crates/loom-engine/src/fspath.rs` was not std-only (`EnvPlatform`, the engine's test `Tmp`), so it was split. `move-proof-at-a50875261.txt` (`move-proof.sh`, through gated-run) compares the old file with the two new ones as a multiset of lines.

| Item | Old (`fspath.rs` at `f6c7e21c3`) | New |
|---|---|---|
| `resolve`, `anchored` (both cfgs), `backslashed` | 8-65 | `loom-fspath/src/lib.rs` 7-66 |
| `canonical_or_resolved`, `real_path`, `without_verbatim_prefix`, `strip_ascii_prefix` (both cfgs) | 67-108 | `lib.rs` 67-108 |
| `project_key`, `slash_key` | 165-174 | `lib.rs` 110-118 |
| tests of the above | 176-278 and 316-320 | `lib.rs` `mod tests` |
| `join_normalized`, `split_root_prefix`, `split_unc` and their three tests | 110-163, 280-314 | stay in `loom-engine/src/fspath.rs` |

Bodies are unchanged. The lines only in the old file are the two `crate::testing::Tmp::new()` calls; the lines only in the new files are the module doc, `pub use loom_fspath::*;`, the engine file's `mod tests { use super::*; }` frame, and a test-only `Tmp` helper in `loom-fspath` (the pattern `std::env::temp_dir()` + pid + counter, removed on drop, as the other crates use). Later commits add the engine's `#![cfg_attr(test, allow(clippy::disallowed_methods …))]` line and a reflow. The `@decision 2bac6209` anchor stays on `anchored`.

## Measurements

`measure-node-prefix-kinds.mjs` with its output `node-prefix-kinds-measurement.txt` (Node v22.16.0): `existsSync` is true for the `\\.\` device alias and false for the plain, `\\?\`, `\\?\UNC\` and UNC aliases (Node reports ENOENT for every verbatim alias). `measure-rust-prefix-kinds.rs` with its output `measure-rust-prefix-kinds.txt`: Rust `std` finds the plain, UNC and device aliases and not the `\\?\` ones. No private paths in either.

## Cargo tree and the first evidence

The first cargo-tree files (`docs/evidence/`) were made through `sed`, which breaks the standing rule that scrubbing goes through the repo scrubber. They are deleted; `cargo-tree-before.txt` and `cargo-tree-after.txt` here are gated-run's own output, not copied.

## Requests (the Lead pushes them)

`windows-cargo-request-r4.json` (the final clean set, 7 tests), `windows-cargo-request-r4-mutant-d.json`, and the earlier `windows-cargo-request.json`, `-r2`, `-r2-mutants`, `-r3`, `-fspath`, `-fspath-r2` and `linux-cargo-request.json` (the POSIX test). All validated with `validateRequest`.

## Disclosures

I compiled one throwaway `rustc` binary (the Rust measurement) while this host's free memory read 1.8 GB, below the 2.5 GB gate; one empty heredoc `cat > file` into scratch by mistake; and one argument-less `sed -i` that errored and touched nothing. None touched the repository.

## Not covered

- The "no git child" claim is proved by result (`is_git_repo` is false for an alias, where a child run in the stripped directory would answer true). A mutant that moves the refusal after the git launch but still returns false is NOT caught.
- A `\\?\` path that folds `..` through an alias segment (`\\?\C:\…\x.\..\repo`) is accepted by Node and missing for Rust's probe: card `6a7ca130`, not fixed here. A plain `\\?\…\repo.` alias is missing for both, with or without the refusal.
- `\\srv\share\..` keeps `loom_fspath`'s string (no trailing backslash).
- The Windows r4 runs cover the final test change; no xtask or workspace-wide test was re-run on the final tip.
