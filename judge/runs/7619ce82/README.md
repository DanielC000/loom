# Card 7619ce82: the skill store's home root asserts the boot's pin

Record: `docs/decisions/7619ce82-the-skill-stores-home-root-asserts-the-boots-pin.md`. Code commit `a4aec9a02`; the crates tree is identical from `b9c1acebf` on (later commits touch only `judge/runs/7619ce82/`). Legs ran through `judge/tools/gated-run.mjs --remote judgebox` via `batch.sh` and `leg.sh` (Linux only), each through `box-cargo-leg.sh` read from rust-port. The first `EXIT=` line of each log is the verdict. This host ran only `cargo check -j 2 -p loom-skills -p loom-gateway -p loom-mcp -p loom --all-targets` (RAM-gated), clean. **Windows is NOT run here**: `windows/cargo.json` (targeted) and `windows/cargo-whole.json` (whole packages) are the requests for the Lead to push.

## Legs (first `EXIT=` line)

| Leg | Log | Tree | Exit | Result |
| --- | --- | --- | --- | --- |
| fmt | `box-1-fmt` | `a4aec9a02` | 1 | red: five formatting diffs in my new test files (fixed in `e9e90af53`) |
| fmt | `box-2-fmt` | `e9e90af53` | 0 | |
| clippy `--workspace --all-targets -D warnings` | `box-2-clippy` | `e9e90af53` | 0 | |
| test loom-skills (whole package) | `box-3-test-skills` | `e9e90af53` | 0 | 288 passed, the nine `home_root_tests` among them |
| test loom-store (whole package) | `box-4-test-store` | `e9e90af53` | 0 | 1233 + 1 + 4 + 1 + 1 + 1 passed |
| test loom lib, one leg | `box-5-test-loom-lib` | `e9e90af53` | 255 | infrastructure: my own `pkill -9 -f <target>/debug/deps/loom-` matched the leg's own `bash -c` and killed its ssh session; one test (`..._renamed_...`) was red (fixed in `b9c1acebf`: it read the swapped-to home through the planted directory instead of the home path) |
| test loom lib, one leg | `box-9-test-loom-lib` | `b9c1acebf` | 124 | the 480 s timeout, on a box at load average ~10 on 12 cores (other sessions' work; one 3-day-old foreign `loom` test process is there and untouched). Not a test result. Split below |
| control (targeted) | `box-6-control` | `b9c1acebf` | 0 | 9 `home_root_tests`, the gateway PUT test, 4 `skills_guard` tests (rename shape included: Linux) |
| test loom-gateway (whole) | `box-10-test-gateway` | `b9c1acebf` | 0 | 732 + 17 passed |
| test loom-mcp (whole) | `box-11-test-mcp` | `b9c1acebf` | 0 | 249 passed |
| `cargo xtask check` | `box-12-xtask` | `b9c1acebf` | 0 | |
| test loom integration targets (all 20 files) | `box-13-test-loom-int` | `b9c1acebf` | 0 | `boot_order` 62, the rest green |
| test loom lib `boot::` | `box-14-test-loom-lib-boot` | `2c32074e5` | 0 | 80 passed |
| test loom lib `--skip boot::` | `box-15-test-loom-lib-rest` | `2c32074e5` | 0 | 1269 passed (80 + 1269 = the 1349 lib tests) |
| fmt, clippy at the tip | `box-16-fmt`, `box-17-clippy` | `2c32074e5` | 0, 0 | |
| clean | `box-18-clean` | | 0 | the box target removed |

`LOOM_TEST_NO_SKIP=1` on every test leg. Before every leg: `df` 71 to 96 GB free (floor 40 GB) and `MemAvailable` 9.5 to 11.4 GB (floor 6.5 GB), read in the same call and printed first in each log (`DISK-FREE-KB`, `MEM`).

## Mutants (m8752 to m8754 only)

Patches in `mutants/`; each applied to a fresh extract at `b9c1acebf` with the plain `patch`, then reversed (`mutants-skills` runs the first two in one extract, so the build is shared). The unmutated tests at the same tree are `box-6-control` (green), which is the restore confirmation.

| Mutant | Mutation | Log | Killed by (an assertion at the site it guards) |
| --- | --- | --- | --- |
| m8752 | `HomeRoot::admit` returns `Ok(())` at once: the home root does not assert | `box-7-mutants-skills` | 5 tests: `each_fs_guard_operation_...` (`home_root_tests.rs:58`, the seven operations are refused with the guard's own refusal), `every_store_write_is_refused_...` (`:112`), `the_pin_is_asserted_before_any_component_...` (`:80`), `a_seed_that_only_backfills_...` (`:144`, "a backfill landed in a shut home"), `a_released_pin_...` (`:205`) |
| m8753 | `StoreLock::run` drops the share at once (`let _ =`) | `box-7-mutants-skills` | `the_lock_holds_a_share_...` (`:157`, "the job did not hold a share of the home claim"), `a_call_waiting_for_the_mutex_...` (`:189`) |
| m8754 | `HomeGuard::guard_skills` returns the store unguarded: the boot's wiring | `box-8-mutant-m8754` | all three `boot::pin_tests::skills_guard` refusal tests at `skills_guard.rs:42` ("a skill write while the home led elsewhere was accepted"), link and rename shape and after the close |

## The bypass grep (`grep-1-bypass.txt`, produced by `bypass-grep.sh` through `gated-run.mjs`)

Pattern: `fs::(write|remove_file|remove_dir|remove_dir_all|rename|create_dir|create_dir_all|copy|OpenOptions)|File::create|OpenOptions::new`. No write to `skills/`, `skill-base/` or `skill-provenance.json` bypasses `fs_guard`. Over `crates/loom-skills/src` outside `fs_guard.rs` and tests it hits four lines, all outside the store: `inject/place.rs:152`, `:155`, `:185` (the would-place probe's scratch under `<home>/tmp`, a named residual) and `inject/target.rs:79` (`.claude/skills` in the session's own working directory, `UserRoot`). Controls: the same pattern on `fs_guard.rs` gives 14 hits and on `inject/place.rs` 3. In the other crates it hits only `loom/src/spawn/skill_scan.rs:218`/`:222`, which is a READ-only open (`options.read(true)`). Section 3 lists every use of `skills_dir()`, `base_dir()` and `provenance_file()` outside `loom-skills`: none outside tests, and the control (the same accessors inside `loom-skills`) hits. Section 4 counts the `fs_guard` calls whose root is `self.home()` (provenance 2, seed 6, store 6, tracked 4, every one under the pin) and 4c lists those whose root is not: the injector's worktree roots, `store.rs:310` (the bundled-asset root, see the record) and `inject/place.rs:198` (`copy_tree` into the would-place probe under `<home>/tmp`: a `UserRoot` that points INTO the home, so it belongs with the probe residual, not with the worktree roots; the record names it and `apply_placement_transforms`).

## Round 2 (reviews RPR 207fdabf and CR 5b4c4f07, both healthy; their minors)

Code tip `c1ecd9769`: `write_skill` and `publish_skill_to_bundled` now ask the home first (`self.home().admit()`); the MCP `skill_write` test, an agent-write test and a publish test are new; `a_users_directory_and_a_plain_path_are_not_asked_the_home` (it could not go red) is dropped and `an_unguarded_store_asks_no_home_and_holds_no_share` is renamed `a_store_built_without_a_home_guard_writes_and_runs_its_lock`. Every source edit went through Edit. Logs are `box-r2-*`; each box leg was its own call with the disk and RAM floors read first.

| Leg | Log | Exit | Result |
| --- | --- | --- | --- |
| fmt | `box-r2-1-fmt` | 0 | |
| clippy `--workspace --all-targets -D warnings` | `box-r2-2-clippy` | 0 | |
| test loom-skills (whole) | `box-r2-3-test-skills` | 0 | 289 passed |
| test loom-mcp (whole) | `box-r2-4-test-mcp` | 0 | 250 passed |
| gateway `skills_routes`, `released_skills_routes` | `box-r2-5-test-gateway-skills` | 0 | 35 passed |
| loom `boot::pin_tests` | `box-r2-6-test-loom-pin` | 0 | 69 passed |
| `cargo xtask check` | `box-r2-7-xtask` | 0 | |
| clean | `box-r2-10-clean` | 0 | |

| Mutant | Mutation | Log | Killed by |
| --- | --- | --- | --- |
| m8768 | `write_skill` does not ask the home first | `box-r2-8-mutants-r2`, `box-r2-9-mutant-m8768-mcp` | `an_agent_write_into_a_shut_home_...` (`home_root_tests.rs:95`: an agent write was not refused as the home), and the MCP test `a_skill_write_into_a_refused_home_...` (`skills.rs:272`: the write answered the "could not record the stamp" refusal, not the fixed error) |
| m8769 | publish does not ask the home first | `box-r2-8-mutants-r2` | `a_publish_into_a_shut_home_...` (`home_root_tests.rs:116`, "a refused publish wrote the bundled asset": the publish was still refused, by its later base write, AFTER the asset was written) |

The restore confirmation is `box-r2-3-test-skills` and `box-r2-4-test-mcp` (the same tree, unmutated, green).

## Named gaps (not claimed)

- Windows is not run (nothing but `cargo check` ran on this host). The Windows legs of `windows/cargo.json` are the request; the rename-shape test is `cfg(unix)` and does not run there.
- The gateway test proves the fixed client text with a stub home guard, not a real swap; the real `HomeGuard` over a real swap is the `skills_guard` tests, which call the store as the route does (`store.lock().run(...)`), not through the gateway router.
- The setup MCP's `skill_write` maps a home refusal to the fixed text (`skill_tools.rs`), and no test pins that mapping; the gateway route's is pinned.
- Three mutant ids were allowed, so "`fs_guard::guarded` stops calling `admit`" (same effect as m8752 for every guarded path), the gateway's client-text mapping and the MCP's were not mutated.
- A swap between the assertion and the write is the `86dda757` residual; reads, the bundled-asset root and the `<home>/tmp` probe scratch are not under the pin (the record).
- The first fmt and `loom-lib` legs failed for the reasons in the table (mine, not pre-existing).
