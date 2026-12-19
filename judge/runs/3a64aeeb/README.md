# 3a64aeeb (P8-5 3c-4b-2b-3): `build_mcp_servers` and the inline `--mcp-config` path elision

Scope and verdicts: `docs/decisions/3a64aeeb-mcp-servers-and-inline-config-elision.md`; cutover notes: `docs/cutover-notes.md`, "the `mcpServers` map of a claude start". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout). This Windows host ran no cargo.

## Legs

| Log | At | Result |
|---|---|---|
| `check-1.txt` | `8134fec26` | EXIT=0 (`cargo check --workspace --all-targets --locked`, the builder only) |
| `fmt-1.txt` | `2aee76f1a` | EXIT=1, 13 rustfmt hunks (applied by hand in `135f2eae3`); kept as the first red |
| `fmt-2.txt` | `135f2eae3` | EXIT=0 |
| `clippy-1.txt` | `135f2eae3` | EXIT=101, `clippy::type_complexity` on a test's case table (fixed with a type alias in `3c689dcd3`); kept as the first red |
| `clippy-2.txt` | `3c689dcd3` | EXIT=0, `-D warnings` |
| `filtered-1.txt` | `3c689dcd3` | EXIT=101, `every_role_mounts_the_servers_...` FAILED: the test compared the companion's orchestration mount without its `alwaysLoad`; a test bug, not a builder bug (fixed in `e541d7c10`); kept as the first red |
| `filtered-2.txt` | `e541d7c10` | EXIT=0, `spawn::` in `loom`: 151 passed |
| `test-1.txt` | `e541d7c10` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`, 3549 passed, 0 failed |
| `xtask-1.txt` | `e541d7c10` | EXIT=0, `cargo --locked xtask ci` |

## Mutants (m6610-m6619, `mutants.json`; `cc7649ae/mutate.mjs`, each with a control of the unmutated tree, all at `e541d7c10`)

| Id | Log | Mutant | Killing test | Result |
|---|---|---|---|---|
| m6610 | `mutants-1` | a `run` session also mounts `loom-tasks` | `spawn::mcp_servers::tests::a_run_session_never_mounts_the_task_server` | KILLED |
| m6611 | `mutants-2` | the companion does not preload its orchestration tools | `...::only_the_companion_preloads_its_orchestration_tools` | KILLED |
| m6612 | `mutants-2` | an auditor mounts the platform server | `...::every_role_mounts_the_servers_the_reference_gives_it_at_the_reference_urls` | KILLED |
| m6613 | `mutants-2` | the codescape mount carries an `Authorization` header | `...::the_codescape_mount_is_an_http_url_without_the_session_token_scoped_to_its_worktree` | KILLED |
| m6614 | `mutants-3` | the placeholder and the literal token swap places | `...::the_token_rides_a_header_as_a_placeholder_...` | KILLED |
| m6615 | `mutants-3` | only a `stdio`-typed mount gets the blank | `...::a_mount_with_no_type_field_is_a_subprocess_too_and_gets_the_blank` | KILLED |
| m6616 | `mutants-3` | the token's own variable name is allowed through the launcher | `...::every_subprocess_mount_is_wrapped_and_has_its_token_blanked_...` | KILLED |
| m6617 | `mutants-4` | a catalog row may take a reserved name | `...::a_catalog_row_cannot_take_a_reserved_name_and_the_legacy_grants_keep_theirs` | KILLED |
| m6618 | `mutants-4` | codescape mounts outside dev and walks the PATH first | `...::the_supervisor_check_runs_only_after_every_cheap_gate_holds` | KILLED |
| m6619 | `mutants-4` | an inline `--mcp-config` prints its paths again | `spawn::spawn_log::tests` (2 of 17 fail) | KILLED |

m6616 changes the FILTER on the launcher's allowlist; it is not the "declared names are read after the blank" ordering the reference's decision names, and no mutant of that ordering exists (the observable effect, the token's own name absent from `--allow`, is the same, so the two are equivalent in output and only the filter is held). After the fix round the filter is also held by `the_launcher_allows_the_names_a_server_declares_but_never_the_tokens_own_name`; m6616 was NOT re-run on it (this round's ids are m6627-m6630 only).

No mutant exists for: the URL path strings of the five unmounted routers (pinned by the role-table test only), the `<mcp-config>` fail-closed branch, `MalformedStdioMount`, `UnsafeSessionId`, the legacy-key exemption of the reserved check, the `url`-keeps-http exception, or the array arm of the elision walk. Each has a test, none was shown red on a known-bad version.

## Fix round (after CR fc575a48 and RPR c4434cb6 on `84be8e71c`)

Crates under test: `68d3ca3d2` (it is the tip the fmt, clippy, test, mutant and xtask legs ran at; later commits are logs and docs only). Linux only (judgebox).

| Log | Result |
|---|---|
| `check-2.txt` | EXIT=0 at `e4dda5081` |
| `fmt-3.txt` | EXIT=1, 5 rustfmt hunks (applied by hand); kept as the first red. `fmt-4.txt`: EXIT=0 at `68d3ca3d2` |
| `clippy-4.txt` | EXIT=0, `-D warnings`, at `68d3ca3d2` |
| `test-2.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`, 3556 passed, 0 failed |
| `xtask-2.txt` | EXIT=0 |

### Mutants (m6627-m6630, `mutants-fix.json`, each with a control of the unmutated tree at `68d3ca3d2`)

| Id | Log | Finding | Mutant | Killing test | Result |
|---|---|---|---|---|---|
| m6627 | `mutants-5` | RPR MAJOR (c2ccc4b0) | `mounts_task_mcp` is true for a `run` session | `loom-contract` `enums::tests::only_a_run_session_mounts_no_task_tools` | KILLED |
| m6628 | `mutants-5` | RPR MAJOR (falsy parity) | an empty repository path passes the codescape gate | `spawn::mcp_servers::tests::an_empty_repository_path_is_no_repository_and_the_supervisor_is_never_walked` | KILLED |
| m6629 | `mutants-6` | CR minor 1 | a subprocess mount with no command is emitted unwrapped | `...::a_subprocess_mount_with_no_command_string_is_refused_never_emitted_unwrapped` | KILLED |
| m6630 | `mutants-6` | CR minor 2 | a reserved pass-through name is not dropped | `...::a_pass_through_name_that_is_reserved_is_dropped_and_any_other_is_kept` | KILLED |

No mutant for: the empty id and empty worktree id rows, the plain-token skip of the codescape id, the `loom-store` side of the shared predicate (its existing run-session tests cover it; not shown red), the `WATCHED_TOOLS` substitution (the matcher test in `spawn::attribution` is the check), `pass_env_reserved_reason`'s own table (a unit test, no mutant).

## Merge round (rust-port `fe21c9175` merged in; fix-range RPR e8d61e9d on `a49b5092d`)

Crates under test: `02dbd9d72` (later commits are logs and docs only). Linux only (judgebox). No new mutants, as ruled: the new drop-log test `a_dropped_pass_through_entry_logs_its_name_part_and_never_a_pasted_secret` was NOT shown red on a known-bad version.

| Log | Result |
|---|---|
| `fmt-5.txt` | EXIT=1, one rustfmt hunk in the new test (applied by hand); kept as the first red. `fmt-6.txt`: EXIT=0 at `02dbd9d72` |
| `clippy-5.txt`, `clippy-6.txt` | EXIT=0, `-D warnings` (at `e8bb9f37d` and `02dbd9d72`) |
| `test-3.txt` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`, 3604 passed, 0 failed |
| `xtask-3.txt` | EXIT=0 |

## Log capture race (found by the first GitHub Linux run of `45d0372c9`)

**Windows runs, PRE-FIX (the crates they ran are `45d0372c9`, before this fix):** `win-w1-1` (run 48188617570, `request-cargo-1`): windows EXIT=0 (24 passed) and linux EXIT=101, `failedTests=spawn::mcp_servers::tests::a_dropped_pass_through_entry_logs_its_name_part_and_never_a_pasted_secret` (the captured text was empty). `win-w1-2` (run 48188702007, `request-cargo-2`): windows and linux EXIT=0, 41 passed each. Both collected with `judge/ci/collect.mjs --tree b3f827ab7f1f8b26dd03f710e59ecec7f27ca630`; w1-1 is kept as the red it is. Neither says anything about the fixed crates.

**Mechanism (read in tracing-core 0.1.36, `callsite.rs`/`dispatcher.rs`):** a call site's interest is computed when it is first reached, from the dispatchers `Rebuilder` can see: while only one dispatcher is registered (`has_just_one`), `Rebuilder::JustOne` asks only the REACHING thread's default dispatcher, and with none it is `never` (`rebuild_callsite_interest`, `unwrap_or_else(Interest::never)`), cached for every thread. A sibling test that reaches `pass_env_is_allowed`'s `warn!` first, on a thread with no subscriber, therefore disables it for the capturing test's thread. `tracing::callsite::rebuild_interest_cache()` after `set_default` does not close the window (a later first reach by another thread caches `never` again), so it was not used. The fix: `spawn::testing::capture` installs ONE global subscriber once (`OnceLock`) with a per-thread writer, so interest is always `always` and the buffer a thread logs into is thread-local, as before. `loom-gateway`'s `listener/tests.rs` `capture()` has the same scoped shape and is named as a follow-up in cutover-notes; `connection_routes/tests.rs` already uses a global subscriber.

| Log | At | Result |
|---|---|---|
| `loop-1.txt` | `0b7b66166` (pre-fix crates) | EXIT=1: `cargo test -p loom --lib spawn::mcp_servers -- --test-threads=8`, 50 iterations, **9 of 50 failed** (iterations 4, 7, 11, 15, 22, 28, 29, 32, 46), each the new drop-log test |
| `loop-2.txt` | `92341e99f` (the fix) | EXIT=0: the same loop, **0 of 50 failed** |
| `fmt-7.txt`, `clippy-7.txt` | `5d6705623` (final crates) | EXIT=0, EXIT=0 |
| `test-4.txt` | `5d6705623` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`, 3604 passed, 0 failed |
| `xtask-4.txt` | `5d6705623` | EXIT=0 |

Not covered: 0 of 50 does not prove the absence of a race (the mechanism above, and the single global subscriber, are why it is expected to hold); the loop covers `spawn::mcp_servers`, not the other users of `capture` (`prepare`, `start_env`), which ran green in `test-4.txt` only; Windows has not run on the fixed tree.

## Windows

Two requests, each windows + linux, `-p loom`, 16 `expectTests` with full module paths: `request-cargo-1.json` (filter `spawn::mcp_servers::tests::`, the first 16 of the 23 module tests) and `request-cargo-2.json` (filters `spawn::mcp_servers::tests::` and `spawn::spawn_log::tests::`; the other 7 module tests, the 6 elision tests and 3 older `spawn_log` tests). Every expected name is `ok` in the box test logs and both filters match.

**FINAL crates (sourceTip `1f077a734`, sourceTree `d816b849a3ee881a0b67e5eb0e84d5eaaabc5884`, collected with `judge/ci/collect.mjs --tree`):** `win-w2-1` (run 48192630274, `request-cargo-1`): windows EXIT=0 and linux EXIT=0, 24 passed each, 0 failed. `win-w2-2` (run 48192713692, `request-cargo-2`): windows EXIT=0 and linux EXIT=0, 41 passed each, 0 failed. The GitHub Linux leg that failed before the capture fix is green. Windows ran ONLY these two filtered requests: no workspace run and no mutant ran on Windows. `win-w1-1` and `win-w1-2` (tip `45d0372c9`, see "Log capture race") are PRE-FIX and stay as the red/green they were.

The elision tests use Windows-form and POSIX-form strings by pure string rules, so they hold on either OS; there is no `cfg(windows)` test in this card. The `loom-contract` and `loom-store` tests of this round ran only on the box.

## Not covered

No real `claude` was started with the map; no capability mount is resolved (the P8-9 seam is empty); the codex call of `buildMcpServers` has no Rust prepare yet.
