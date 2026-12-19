# Card 03baf4ff, sub-card F1: the credential-grant notice and the operator retirement at boot

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's. Code tip of every leg below: `b29cd03d7`.

| Log | What it shows |
| --- | --- |
| `fmt-1.txt`, `clippy-1.txt` | `cargo fmt --check` and `cargo clippy --workspace --all-targets --locked -- -D warnings`: EXIT=0 on the first run. |
| `unit-1.txt` | `loom-contract` and `loom-store`, filter `seed customization`: 28 + 97 passed, 0 failed (the new `seed::notice::tests`, `seed::retire::tests` and the four `equals_own_snapshot` tests included). |
| `test-1.txt` | `cargo test --workspace --locked`: 2086 passed, 0 failed, EXIT=0. |
| `xtask-1.txt` | `cargo --locked xtask ci`: EXIT=0. |
| `mutants.json`, `mutants-1.txt`, `mutants-2.txt` | 14 crate-local mutants `m5464`, `m5467` to `m5479`, one control run per filter (0 failed), each KILLED by a named test (the failing test is printed under its line). |
| `scenarios-rust-1.txt` | `db-boot-fans-the-grants-of-a-profile-out-to-its-agents-once-keeping-only-what-each-project-reaches`: RED, BLOCKED. Its 14 fan-out checks pass; it then reads `GET /api/setup/home`, which is card `d98098aa`, and dies on `.json.project`. |
| `scenarios-rust-2.txt` | The three idle scenarios that plant a retired `operator` session: RED, BLOCKED at `session start failed 404` (the session routes are not landed). |

Merged tip: local `rust-port` (it holds `f228545b5`, card 53482633) merged in as `39c737f44`. Re-run on that tip, all EXIT=0: `fmt-2.txt`, `clippy-2.txt`, `test-2.txt` (2108 passed, 0 failed), `xtask-2.txt`, and all 14 mutants KILLED again (`mutants-3.txt`, `mutants-4.txt`). The scenario logs above are from the pre-merge tip; their blockers (`GET /api/setup/home`, session start 404) are routes this merge does not add.

Delete-predicate mutants `m5480` (drop `!agent.endpoint`), `m5481` (drop `!has_history`), `m5482` (drop `profile_pristine`), `m5483` (an absent or null profile reads as not pristine): see `mutants-5.txt`.

`LOOM_DEV`: neither the notice nor the retirement reads it, so the DoD's "both `LOOM_DEV` states" is N/A for this card. The seed tests that run both states anyway: `two_boots_in_each_dev_state_seed_the_same_rows_and_the_second_writes_nothing` (`dev` false and true, both through `seed_boot`, so the new steps run in each), and the notice tests build their home with `dev` false while the retire tests build theirs with `dev` true (`with_home()` in each).

## Windows

GitHub Actions run `47633572139`, collected into `win/` (`SUMMARY.txt`, `judge-windows-cargo/`) with `judge/ci/collect.mjs --tree`. Snapshot commit `a61b15d8d` (snapshot tree `8a881724d`: the source tree plus the one added `judge/ci/run-request.json`), built from the branch tip `44fdf6423` with no merge object; source tree `bd66ceb834e4400a02625d8f380848998a0e048d`. Result: first `EXIT=0`, 2097 passed, 0 failed, 0 ignored, 0 SKIP, all 16 expected tests ok. completeness=UNCHECKED, as `collect --tree` states.

No `gen` leg: the seed text is unchanged.
