# Card 77a5b637, sub-card C1: the profile validators, the profile routes and the grant reach

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`, earlier red rounds are kept under their own names.

| Log | Commit | What it shows |
| --- | --- | --- |
| `unit-1.txt` | `e65a5f475` plus the leg script | `loom-contract`, filter `profile`: 51 passed, 0 failed (before the route layer existed). |
| `fmt-1.txt`, `clippy-1.txt` | the route commit | RED: rustfmt diffs; clippy `result_large_err` on two route helpers. |
| `fmt-2.txt`, `clippy-2.txt` | the format-and-box commit | fmt and clippy EXIT=0. |
| `test-2.txt` | same | RED, workspace total: 1345 passed, 1 failed (`an_edit_merges_over_the_stored_profile_and_null_clears_what_is_nullable`: the TEST wrongly expected no `grantReach` for a role cleared to null, which is a reportable widening). |
| `test-3.txt`, `xtask-3.txt` | the test-fix commit | `cargo test --workspace --locked`: 1346 passed, 0 failed; `cargo xtask ci` EXIT=0. |
| `mutants-1.txt`, `mutants.json` | same | 23 crate-local mutants `c01` to `c23`, all KILLED (each by a named test in the log). |
| `slice-1.txt` | the test-fix commit | Harness error (`unable to open database file`: the event rows were read after the daemon's folder was removed); fixed in `slice-compare.mjs`. |
| `slice-2.txt`, `slice-compare.mjs`, `slice.sh` | the last code commit | 115 rows against the TS daemon, all raw-equal; the perturbed control exits 1. Rust binary built IN-TREE. |
| `scenarios-1.txt` | the test-fix commit | `rest-profile-crud` PASS (4 checks). |
| `scenarios-2.txt` | the last code commit | `rest-profile-crud` and `e2e-profile-harness-persistence` PASS; `e2e-profile-grant-reach-and-role` FAIL at its first step (`agent create failed 404`): it binds agents through `POST /api/agents`, which card `90098386` ports. That scenario is not reachable until then; the same facts are pinned here by the route tests and by 115 slice rows (planted agents bound to a planted profile, the reach and the event rows). |

Fix round (after the forward-merge of `rust-port`, tip `526d5e7ed` plus the commits named below; fmt/clippy/test/xtask ran on the commit before the last label-only slice commit):

| Log | What it shows |
| --- | --- |
| `win-78d1cae49/` | Windows run 47605868539 collected with `--tree 572215fed82efbb23cc9640745160f547bed7542` (source tip `78d1cae49`, the pre-merge tip): `windows-cargo` EXIT=0, 1090 passed, 0 failed. It does not cover the fix-round code. |
| `fmt-3.txt` | RED: rustfmt diffs in the new route code. `fmt-4.txt` EXIT=0. |
| `clippy-4.txt` | RED: an unused `ErrorKind` import after the shared `invalid`/`failed` were adopted. `clippy-5.txt`, `clippy-6.txt` EXIT=0. |
| `test-5.txt`, `test-6.txt` | `cargo test --workspace --locked` EXIT=0: 1365 and 1366 passed, 0 failed (workspace totals). `xtask-5.txt`, `xtask-6.txt` EXIT=0. |
| `mutants-2.txt`, `mutants-3.txt`, `mutants-2.json` | The re-aimed `c03` (the agents read inside the delete's transaction swallows its fault), `c04` and the new `c24` (the PUT reach reads the pre-write agents), `c25` (setup assignable allows human-only fields), `c26` (setup locks no role), `c27` (a string body spread by char): all KILLED, each by a named test. `c25` first SURVIVED (no test pinned `setup_assignable_profile_error`); `mutants-3.txt` shows it KILLED after the test was added. `c01` to `c23` other than `c03`/`c04` were not re-run: their killing tests are unchanged. |
| `test-7.txt` | After the second forward-merge (companion store, skills round A): RED, the conflict in `remote_tier.rs` was resolved by keeping all four rows, which listed the now-ported skills and profiles rows in `UNPORTED` as well (`every_tier_one_row_is_a_registered_route_or_a_named_unported_one_and_never_both`: a row is named twice). `fmt-7`, `clippy-7`, `xtask-7` EXIT=0. |
| `fmt-8.txt`, `clippy-8.txt`, `test-8.txt`, `xtask-8.txt` | The merged tip with the four rows removed from `UNPORTED`: all EXIT=0, workspace 1586 passed, 0 failed. |
| `win-668aaf75f/` | Windows run 47610458282 collected with `--tree 24060732951bff5f7c37b3645a64f02f4249caba` (source tip `668aaf75f`, the merged tip): `windows-cargo` EXIT=0, 1574 passed, 0 failed; the 12 expected profile, store and setup tests all `ok`. |
| `slice-3.txt`, `slice-4.txt` | 115 rows against the TS daemon, all raw-equal, the perturbed control exits 1; the 13 bundled-named list rows are now compared with `bundled`/`customized`/`updateAvailable` stripped (name order and every other field kept). |

What the slice does not compare: the three customization keys of the 13 profiles the fixture seeded under bundled names (decision D3, the reference reads them `bundled: true`); a custom codex provider bound to a stored Connection (the fixture holds none; the route tests cover the binding).
