# Evidence index, card f0f65fc8 (the agent skill write guard ignores ASCII case)

Code under test: `crates/loom-skills/src/agent_guard.rs` (+ `tests.rs`) and the setup tool test in `crates/loom-mcp/src/setup_tools/tests/skills.rs`. Code tip `f49e7fd752f4012f0b143870945b5ba9ddf1927c`. Every leg ran on judgebox through `box.sh` and `legs.sh` (copies of the `aa6042d4` scripts); each log prints the archive's own commit id.

| Leg | Log | Result |
| --- | --- | --- |
| fmt `--check` | `fmt-1.txt` | EXIT=0 |
| clippy `--workspace --all-targets -D warnings` | `clippy-1.txt` | EXIT=0 |
| `cargo test --workspace --locked --no-fail-fast` | `test-1.txt` | EXIT=0, 2310 passed, 0 failed (the absence of a `SKIP:` line proves nothing: libtest captures a passing test's `eprintln!`) |
| `cargo xtask ci` | `xtask-1.txt` | EXIT=0 |
| mutants `m5721` to `m5725` | `mutants-1.txt` | control green (`agent_guard::` 11 ran, 0 failed); all 5 KILLED; tree hashes equal before and after |

Platforms: Linux on judgebox. Windows was not run by me. The Lead's Windows leg, GitHub run `47678643246` on `5d174f312`, was green with `LOOM_TEST_NO_SKIP=1` (which is what proves no test skipped), and all four expected tests, including the `#[cfg(windows)]` premise test, passed.

| Id | Mutation | Killing test(s) |
| --- | --- | --- |
| `m5721` | exact name compare | `a_case_variant_of_a_bundled_name_is_refused`, `on_a_case_sensitive_filesystem_the_case_variant_is_still_refused` |
| `m5722` | only the requested name is lowercased | the same two |
| `m5723` | only the bundled name is lowercased | `a_case_variant_of_a_bundled_name_is_refused` (the `WORKER` request), through the `pub fn` contract only: an uppercase request cannot reach the guard from `skill_write`, which validates the name first |
| `m5724` | prefix match instead of equality | `a_valid_lowercase_bundled_set_refuses_exactly_its_own_names` |
| `m5725` | a case variant returns `Ok` | the same two as `m5721` |

Not covered: the setup tool test `a_case_variant_of_a_bundled_name_is_refused_and_writes_nothing` has no mutant of its own (the guard mutants are killed in `agent_guard::`); the Windows premise test is not run on Linux.
