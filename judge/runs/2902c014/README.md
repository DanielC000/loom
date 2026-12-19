# Card 2902c014: the skill-injection probe scratch asserts the boot's pin

Record: `docs/decisions/2902c014-the-skill-injection-probe-scratch-asserts-the-boots-pin.md`. Legs ran through `judge/tools/gated-run.mjs --remote judgebox` via `leg.sh` (Linux only). The first `EXIT=` line of each log is the verdict. This host ran only `cargo check -j 2` (RAM-gated) and the landing-check scripts (all exit 0).

Two rounds. Round 1 (logs `box-1` to `box-15`, code `35c28fa16`..`13d15a847`) gave the probe a root at `<home>/tmp`. Both reviews found that `guarded` link-checks only components, so a link planted AT `<home>/tmp` was followed. Round 2 (logs `box-r2-*`) keeps the home as the root and passes `["tmp", name]` as components. Round 1's logs are kept as history; the round 2 tip is the one that counts.

## Round 2 legs (tree `e0dc45b1e`)

| Leg | Log | Exit | Result |
| --- | --- | --- | --- |
| fmt | `box-r2-1-fmt` (tree `5f45fbf8f`), `box-r2-2-fmt` | 1, 0 | the first was red on two lines of my tests (fixed in `e0dc45b1e`) |
| clippy `--workspace --all-targets -D warnings` | `box-r2-3-clippy` | 0 | |
| mutants m8790-m8794, m8796 | `box-r2-4-mutants` | 101 | all six killed (101 is the script's "none survived") |
| test loom-skills (whole) | `box-r2-5-test-skills` | 0 | 293 passed |
| test loom-gateway (`skills_routes`, `released_skills_routes`) | `box-r2-6-test-gateway` | 0 | 35 passed |
| test loom-mcp (whole) | `box-r2-7-test-mcp` | 0 | 250 passed |
| test loom lib `boot::` | `box-r2-8-test-loom-boot` | 0 | 80 passed |
| test loom lib `--skip boot::` | `box-r2-9-test-loom-rest` | 0 | 1293 passed |
| `cargo xtask check` | `box-r2-10-xtask` | 0 | |
| clean | `box-r2-11-clean` | 0 | the box target removed |

Before every leg the script printed `DISK-FREE-KB` (above 40 GB) and `MemAvailable` (above the floor) first in the log.

## Mutants (m8790 to m8794 and m8796 only)

Patches in `mutants/`, regenerated for the round 2 code, each applied to a fresh extract and reversed (`leg.sh mutants`, the loom-skills `inject::` and `home_root_tests::` tests per mutant). The unmutated control is the same tests in `box-r2-5-test-skills`.

| Mutant | Mutation | Killed by (assertion, `box-r2-4-mutants`) |
| --- | --- | --- |
| m8790 | the probe's `tmp` area is made by raw `create_dir_all` | `a_would_place_probe_away_from_the_home_makes_nothing_...` (`place/tests.rs:167`, the area was created under a shut home) |
| m8791 | `create_new_dir` does not go through `guarded` | `each_fs_guard_operation_under_the_home_root_asserts_the_pin_first` (`home_root_tests.rs:59`) |
| m8792 | a dropped probe removes by raw `remove_dir_all` | `a_probe_dropped_away_from_the_home_removes_nothing_...` (`place/tests.rs:184`, the marker is gone) |
| m8793 | `for_home`'s root is a non-asserting `HomeRoot::new` | three away tests (`:166`, `:184`, `:197`) |
| m8794 | the probe dir is made with the non-exclusive `create_dir` | `the_probe_is_never_created_in_a_directory_that_already_sits_at_its_name` (`:112`), `a_probe_whose_every_candidate_name_is_taken_is_not_created` (`:147`) |
| m8796 | the probe's root is `<home>/tmp` itself (the round 1 shape) | `a_probe_is_refused_when_a_link_sits_at_the_homes_tmp_and_nothing_lands_behind_it` (`:213`, a probe was made through a link at the home's tmp), and the env wiring test (`env/tests.rs:12`) |

## Notes

- `7619ce82/bypass-grep.sh` section 1d (the control "the same pattern on `inject/place.rs`, known present") now counts 0 there BY DESIGN: the probe no longer writes by raw `std::fs`. Its section 1 expectation of the three `place.rs` sites is therefore also gone. Re-running that script now shows only `inject/target.rs:79` (a `UserRoot` write in the session's own working directory).
- The probe-dir tests that plant a link or a directory work in the `tmp` area under the root they pass to `Probe::create_named`.

## Named gaps

- Windows is not run here. `windows/cargo.json` is the request for the Lead to push. The link-planting tests (`link_dir`) return early when no link can be made; the Windows CI makes them with `mklink /J` and `LOOM_TEST_NO_SKIP=1`, where a failure to make one FAILS rather than skips.
- m8792's "planted under the swapped-to home" is modelled by a marker inside the probe directory at its stored path (the guard is a switch, not a second home): a raw removal through that path deletes it.
- The probe's contents (`copy_tree`, `apply_placement_transforms`) are first-admit only; `<home>/tmp/scratch/<sid>` and a placement into a project whose cwd is under `<home>/workspaces` are unpinned (the record). Follow-up cards.
