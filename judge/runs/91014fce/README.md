# Card 91014fce: the `/mcp-setup/{session_id}` mount

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's. The code tip of every green leg below is `d2e16aaf6`; later commits change only docs, `leg.sh` and these logs (the `test-1` and `xtask-1` legs ran on the last of them, `ci(gateway): run the box test leg with LOOM_TEST_NO_SKIP`).

| Log | What it shows |
| --- | --- |
| `gw-1-red-scan.txt` | RED: the first design used `.fallback_service(` outside `tier.rs`; `no_source_file_registers_a_route_outside_the_tier_module` refused it. The gate moved into `TieredRouter::gated_service`. The same run showed the `1e400` test's first guess was wrong. |
| `gw-2-red-1e400.txt` | RED: the transport answers `1e400` with HTTP 415, not 422. The test pins what was observed. |
| `gw-3.txt` | `loom-gateway` filters `setup_mount` and `tier::tests`: 26 passed, 0 failed. |
| `fmt-1-red.txt` | RED: two lines of the new tests not rustfmt-formatted. |
| `fmt-2.txt`, `clippy-1.txt` | `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets --locked -- -D warnings`: EXIT=0. |
| `test-1.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`: 2376 passed, 0 failed, EXIT=0. |
| `xtask-1.txt` | `cargo --locked xtask ci`: EXIT=0. |
| `mutants.json`, `mutants-1.txt` | the 11 mutants `m5730` to `m5740`; the controls ran (`setup_mount::tests` 9, `tier::tests` 17, 0 failed); all 11 KILLED. |
| `scn-rust-1.txt` | the five sweep scenarios, filtered, against the Rust binary built in-tree: 0/5 green, 39 checks. |
| `scn-rust-parent-35e1df6dc.txt` | the same five at the parent commit: the same 0/5 and the same failing checks (only the temp directory name differs). |

## Mutants

| Id | Mutation | Killed by (first failing; the rest are in `mutants-1.txt`) |
| --- | --- | --- |
| `m5730` | the role gate lets every session through | `a_session_that_is_not_a_setup_session_gets_the_exact_404_on_post_get_and_delete` |
| `m5731` | the 404 body text is altered | the same |
| `m5732` | the gate admits a manager instead of a setup session | six tests: the setup-session tests by an assertion (404 against 200) and by panics in `Reply::tool_data` and `json`, and the 404 test |
| `m5733` | a plain session with no role passes | the same (plain session row) |
| `m5734` | the home guard answers false | `the_home_guard_is_the_real_one_so_a_profile_bound_in_a_project_rooted_at_an_ancestor_of_the_home_cannot_become_a_manager` |
| `m5735` | the home guard bars the home but not its ancestors | `the_real_home_guard_bars_the_home_and_its_ancestors_and_nothing_else` |
| `m5736` | the mount is registered at the Public tier | `tier::tests` (the table) |
| `m5737` | `project_init` builds under the work directory, not the workspace base | `project_init_creates_its_directory_under_the_workspace_base_the_rest_route_uses`, by a panic at the `read_dir` `unwrap` of the workspace base (no assertion line) |
| `m5738` | the measured directory is another project's | `project_archive_reports_the_bytes_the_rest_route_measures_in_the_projects_work_directory` |
| `m5739` | the role gate applies to POST only | `a_session_that_is_not_a_setup_session_gets_the_exact_404_on_post_get_and_delete` |
| `m5740` | the role gate layer is not applied to the mount | the same |

## The sweep scenarios are red, before and after

None is green, so none is claimed. The failures are routes other steps own and the session start (404, P8-5); no failing line names `/mcp-setup`. See `docs/cutover-notes.md`, section "the `/mcp-setup/{session_id}` mount".

## Final legs on the merged tip

`rust-port` `00e41df26` was merged in (`Merge branch 'rust-port'`, no conflicts). On that tip: `fmt-3.txt`, `clippy-2.txt`, `xtask-2.txt` EXIT=0; `test-2.txt` (`LOOM_TEST_NO_SKIP=1`) 2377 passed, 0 failed; `mutants-2.txt` all 11 KILLED, controls green. These supersede the earlier rows as the cited ones.
