# fa1ec761 (3c-3a): the spawn deny-rule builders and the 3c-2 follow-ups

Legs ran on judgebox through `gated-run --remote judgebox` and `leg.sh`, every cargo step `--locked`, `LOOM_TEST_NO_SKIP=1` on the test legs. The source under test is the tree of commit `8ad969599`; the later commits change only `leg.sh`, mutant specs, requests and this folder (`git diff --stat 8ad969599 <tip> -- crates docs packages` is empty).

| Log | Leg | Result |
|---|---|---|
| fmt-1.txt | `cargo fmt --check` at `2f4f11664` | EXIT=1, eight rustfmt diffs (all applied in `8ad969599`) |
| fmt-2.txt | `cargo fmt --check` at `8ad969599` | EXIT=0 |
| clippy-1.txt | `clippy --workspace --all-targets -D warnings` at `8ad969599` | EXIT=0 |
| test-1.txt | `cargo test --workspace` at `8ad969599` | EXIT=0, 3186 passed, 0 failed |
| mutants-1.txt | m6416-m6435 on the engine and loom crates | 20 of 20 KILLED, each by a failing named test (no MISBUILT, no BAD-SPEC) |
| mutants-2.txt | m6419 and m6432 re-run against the `loom` crate's `spawn_env` tests (`mutants-loom.json`), because the first pass proved those two only in `loom-engine` | 2 of 2 KILLED (`a_spawn_env_never_prints_a_secret_in_debug_...`, `the_log_lines_for_a_session_env_entry_the_spawn_drops_...`) |
| xtask-1.txt | `cargo --locked xtask ci` at `e02e36b46` | EXIT=0 |

New tests: `deny_rules::tests` 17, `permission_rules::tests` 7, `loom_home_registry::tests` 4, `fspath::tests` 3 new (6 in the module), `env::tests` 3 new, `env_warnings::tests` 1 new, `spawn_env::tests` 25 (was 20), `disallow` exact-name pin, `loom-contract/tests/obsidian_auto_start.rs` 1 new and 1 renamed.

Mutants used: m6416-m6435, all twenty (m6419 and m6432 twice, in two crates). A kill is an assertion failing in a named test, never a build error.

Windows: `windows-request-engine.json` (16 expectTests, 7 filters) and `windows-request-loom.json` (12 expectTests) are the hosted `cargo test` requests; they have NOT been run by this worker (the Lead pushes the snapshot). Until they return, no `cfg(windows)`-dependent claim is verified: the tests pass `EnvPlatform` as a parameter, so the Windows rule shapes run on Linux too, but a real Windows `canonicalize` (the `\\?\` strip) is exercised only by the hosted leg.

What no leg covers: clippy ran on Linux only, so the `cfg(windows)` code (the code-unit prefix strip, the Windows-only tests) is never linted; `env_names_match` folds with full-Unicode uppercase (`ß` to `SS`), unlike Windows' per-unit upcase, which fails safe (it over-drops); a real `claude` spawn (nothing calls these builders yet; the prepare closure is 58cf9cb0), a real junction on Windows, the platform-independent `obsidian_auto_start` integration test on Windows (a named gap: it reads no OS state), and a source-scanning guard for new home paths (decision record D5).

## Fix round 1 (Lead gen 541; round-0 logs above are kept unchanged)

Source under test: the tree of commit `14aff9818`; later commits change only evidence and this README. Mutants m6457-m6464 (all eight used, none returned; m6459 ran twice, once per test module).

| Log | Leg | Result |
|---|---|---|
| fmt-r1-1.txt | `cargo fmt --check` at `3baae3da1` | EXIT=1, two rustfmt diffs (applied in `14aff9818`) |
| fmt-r1-2.txt | `cargo fmt --check` at `14aff9818` | EXIT=0 |
| clippy-r1-1.txt | `clippy --workspace --all-targets -D warnings` at `14aff9818` | EXIT=0 |
| test-r1-1.txt | `cargo test --workspace` at `14aff9818` | EXIT=0, 3194 passed, 0 failed |
| mutants-r1-1.txt | m6457-m6464 (`mutants-r1.json`) | all KILLED, each by a failing named test, controls green |
| xtask-r1-1.txt | `cargo --locked xtask ci` at `7d11e3968` | EXIT=0 |

What changed: the relocated transcript root is folded like `path.join` (`join_normalized`, POSIX and Windows rules); the project id is a token; `union_deny` judges a batch against the list before it; `env_names_match` now decides the claude-config-dir, real-home and always-scrubbed names; the Windows case-fold of a rebound root is tested; the verbatim-prefix strip works on the path's own code units; the records and one test name are corrected.

Mutants: m6457 root not folded (3 tests), m6458 trailing dot accepted, m6459 union dedupes inside its batch (permission_rules and deny_rules tests), m6460 Windows name match case-sensitive (8 tests, which also proves the three predicates route through it), m6461 Windows home comparison case-sensitive, m6462 verbatim strip re-encodes a non-Unicode path, m6463 a relative join drops a leading `..`, m6464 no drive prefix.

The T5 test (`the_log_lines_for_a_session_env_entry_the_spawn_drops_never_carry_its_value`) pins the RENDERED log lines (`SpawnEnvWarnings::lines`), not a tracing capture; the tracing-capture variant moved to 58cf9cb0, where the caller that logs them is built. Named follow-up, not done: `loom/src/env.rs` `normalized` (line 259) still folds env names with its own `to_ascii_uppercase`.

Windows requests: `windows-request-engine.json` (16 expectTests), `windows-request-loom.json` (12) and `windows-request-engine-windows-only.json` (1, a `cfg(windows)` test: collect it with `--expect-os windows`). None has been run by this worker.

Privacy: the committed files in this folder were grepped, NUL-stripped, for these categories: a box home path, a Windows profile path, a private-range address, a mailbox word and the owner's login name. None found.

## Fix round 2 (RPR b52fb3d9)

Code under test: commit `341f2156b`; later commits change only this folder. Mutants m6467 and m6468 (both used, none returned).

| Log | Leg | Result |
|---|---|---|
| fmt-r2-1.txt | `cargo fmt --check` | EXIT=0 |
| clippy-r2-1.txt | `clippy --workspace --all-targets -D warnings` | EXIT=0 |
| test-r2-1.txt | `cargo test --workspace` | EXIT=0, 3195 passed (one new test), 0 failed |
| mutants-r2-1.txt | m6467 and m6468 (`mutants-r2.json`), controls green | all KILLED by assertion |
| xtask-r2-1.txt | `cargo --locked xtask ci` | EXIT=0 |

What changed: `split_unc` skips any run of separators between the UNC host and share, as Node's `win32.normalize` does (`\\srv\\share\cfg` gives `//srv/share/cfg/projects`; `\\srv\` gives `//srv/projects/`, hand-derived from Node's algorithm); `join_normalized` with an empty base returns the rest alone, as Node does. Records: D7 residuals, D8 read-path parity statement; the `env_names_match` doc is narrowed.

Mutants: m6467 restores the old empty-share fallthrough (killed in `fspath::tests` and in `deny_rules::tests`), m6468 removes the empty-base guard (killed by `a_join_with_an_empty_base_is_the_rest_alone_as_node_has_it`).

Hosted Windows and Linux leg W3 (run by the Lead on the trial merge of mainline `6da19866f` and `fe385cdf6`, source tree `bf919fcc6b4a7f51b688ebc9ce87661c5dffab7e`, source tip `b64d1bf9a`). W1 and W2 were superseded and are NOT collected here; they are recorded on the card. Collected with `judge/ci/collect.mjs --tree`, checked against copies of the three request files that add the recorded `sourceTip` and `sourceTree` (the committed requests carry neither; the Lead's push tool sets them), `--expect-os` over each request's OSes. Every committed log blob is byte-identical to its download (`git hash-object --path` against the staged blob); `SUMMARY.txt` is collect's own output.

| Folder | Run | Windows | Linux | expectTests |
|---|---|---|---|---|
| win-w3-engine | 48063085196 | 111 passed | 113 passed | 16 of 16 |
| win-w3-loom | 48063175235 | 25 passed | 25 passed | 12 of 12 |
| win-w3-engine-windows-only | 48063260998 | 8 passed | n/a | 1 of 1 |

All EXIT=0, 0 failed. Windows `canonicalize` and the code-unit prefix strip are now exercised on a real Windows runner (previously a named gap). Not covered: clippy on Windows (see above).

Windows requests: only `windows-request-engine.json` changed (the empty-base test replaced `env::tests::debug_prints_the_env_names_and_never_a_value` to stay at 16 expectTests; the UNC cases ride inside tests already named). `windows-request-loom.json` and `windows-request-engine-windows-only.json` are unchanged.
