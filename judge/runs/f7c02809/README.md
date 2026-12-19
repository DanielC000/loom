# Card f7c02809: refuse a store handle opened through a retargeted home

Record: `docs/decisions/f7c02809-a-store-handle-opened-through-a-retargeted-home-is-refused.md` (read its "Verdicts on the TS decisions" and "Residuals"). Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on test legs). Non-mutant legs share `~/loom-judge/f7c02809-target`; mutant legs have their OWN `~/loom-judge/f7c02809-mutant-target` since round 2 (a mutant leg cannot poison the main target). Every leg refuses to start below 40 GB free (`DISK-FREE-KB` is a log's fourth line). Platform for every box log: Linux. This host ran only `cargo check -j 2 --all-targets` (it compiles the Windows shim and the `cfg(windows)` compare).

## What the code does (both OSes bind the HELD file to the path at ONE instant; neither is closed against every race)

- New crate `crates/loom-sqlite-handle` (layer 0, `rusqlite` only). The only `unsafe` is `win_handle.rs` (Windows). `OpenedDb`: `path()` (SQLite's canonical path), POSIX `has_moved()` (SQLite's own `HasMoved` through rusqlite's SAFE `file_control`, asked at the compare), Windows `file()` (the held HANDLE, for identity reads only).
- `loom-store`: `OpenedCheck`, asked right after each open ("the DB opened" at `db_thread.rs`, "the backup source opened" at `backup.rs` `copy_online`) before any statement or page copy.
- `loom::real_home::HomePin::assert_opened`: the by-path assertion; a `loom.db` that is itself a link is refused on BOTH OSes with its own reason (`DatabaseIsLink`, text carries TS's remedy "Link or relocate the whole LOOM_HOME directory instead"); then `opened_in_home`. POSIX: `HasMoved` says "not moved" AND the opened path's parent `{dev, ino}` equals the PIN. Windows: the held handle's identity equals `<home>\loom.db` as the path leads now. Round 1 had only the POSIX parent compare, which a real-directory RENAME away and back defeats (SQLite computes the canonical path before the open); `HasMoved` closes that shape, the pin compare still closes the link shape.
- The double-swap window starts at the home stat inside `assert_opened`; an accept by the compare is not an accept by the boot (the next assertion re-asserts), so escaping needs A -> other -> A -> other -> A.

## Tests

- Refusal tests (`pin_tests.rs`), store and backup source, each in the LINK shape (both OSes) and the RENAME shape (POSIX, real directories, no link). `away_and_back` sends the home away after the open's own assertion and back at the first of the new check's Before or the next assertion that existed before the check, so with the check removed the home still comes back and the tests die at their refusal assertion (`:741`), never at a premise line.
- Premise tests (a check that accepts everything): the open really reached the OTHER home, decided without the code under test (POSIX: identity of the opened path's parent against the identity of each home directory taken BEFORE the retarget; Windows: `handle_stat` against `file_stat`). Link shape: shim-independent oracle after `close`: the other home's `loom.db` holds the schema (non-empty) and the claimed home's is 0 bytes. Rename shape: SQLite itself may refuse the later writes (database moved), so only the open is asserted.
- `a_loom_db_that_is_a_link_is_refused_with_its_own_reason` (both OSes; skips only if the host refuses a file symlink).
- `real_home/tests.rs` (POSIX): `opened_in_home` against a pin that is NOT the current home (kills a pin-vs-home-now mutant), and a moved database in the pinned directory (kills a dropped `HasMoved`). `loom-sqlite-handle` unit tests, including a database whose directory was renamed away and replaced.
- Existing tests changed: `STAGES` (nine entries) and the stay-in-place swap now expects "the DB opened".

## Round 2 legs (code tip `ad728bd42`; later commits add docs and Windows requests only). Disk readings are GiB from each log's `DISK-FREE-KB`

| Leg | Log | Result | Disk free |
| --- | --- | --- | --- |
| fmt | `box-r2-fmt-final` (`-1`, `-2`: red runs that led to the formatting fixes) | exit 0 | 144.4 |
| clippy | `box-r2-clippy-final` | exit 0 | 144.4 |
| xtask | `box-r2-xtask-final` | exit 0 | 143.8 |
| loom-sqlite-handle | `box-r2-handle-final` | 4 passed | 143.8 |
| loom-store | `box-r2-test-store-final` | exit 0 (lib 1217 passed) | 143.4 |
| loom (all targets) | `box-r2-test-loom-final` | exit 0 | 142.8 |
| rest of workspace | `box-r2-test-rest-final` | exit 0 | 141.1 |
| control (`boot::`, `real_home::`, `stopping::`, `shutdown_marker::`, `backup::`) | `box-r2-control-final` | 122 passed (`box-r2-control-2` was RED: the rename tests died at `:741` because `has_moved` was sampled when `OpenedDb` was built, before the compare; fixed by asking at the compare, `box-r2-control-3` green) | 139.7 |

Only `f7c02809-target`, `f7c02809-mutant-target` and one round directory exist on the box at a time (each leg removes its checkout); `leg.sh <sha> clean` removes both targets.

## Mutants (ids m7860 to m7870 used; the range is m7860 to m7889)

Patches under `mutants/` compile in the plain library build. Logs `box-r2-mutant-<name>.txt` on tip `ad728bd42`. A kill below is a behavioural assertion; "premise lines" are failures where the mutant removed the hook that drives a premise test and are never counted. `:154` (stage-order control) means "the check is reached".

| Mutant | Mutation | Kill (panic lines) | Disk free GiB |
| --- | --- | --- | --- |
| m7860 | POSIX pin compare ignored (`dir.identity == pinned \|\| true`) | `real_home/tests.rs:543` (a pin of another directory accepted); `pin_tests.rs:741` in the link-shape store and backup refusal tests (3 failed) | 115.8 |
| m7861 | Windows identity compare ignored | cfg(windows): not exercised on the box; Windows kill below | n/a |
| m7862 | store: check not asked | `:741` (store link and rename refusal tests), `:125` (stay-in-place refused at another stage), `:154`; premise lines `:859` not counted (6 failed) | 144.4 |
| m7863 | backup source: check not asked | `:741` (backup link and rename refusal tests), `:951` (linked loom.db refused at the wrong stage), `:154`; premise lines not counted (6 failed) | 144.4 |
| m7866 | store: verdict discarded | `:125`, `:741` (store link and rename refusal tests) (3 failed) | 144.4 |
| m7867 | backup source: verdict discarded | `:741` (backup link and rename refusal tests), `:951` (3 failed) | 144.4 |
| m7868 | POSIX `HasMoved` not asked (`has_moved().is_ok() \|\| true`) | `:741` in the RENAME-shape store and backup refusal tests; `real_home/tests.rs:561` (a moved database in the pinned directory accepted) (3 failed; the link-shape tests still pass, as the pin compare covers them) | 128.3 |
| m7869 | linked `loom.db` not refused (`is_symlink() && false`) | `pin_tests.rs:951` (refused for another reason or stage than `DatabaseIsLink`) (1 failed) | 128.1 |
| m7870 | POSIX pin replaced by the home as it stands now | `real_home/tests.rs:543` only (1 failed) | 128.1 |

## Windows

- Round 1 (source `4e0d64c94`; collected with `collect.mjs --snapshot <sha>` into `win-r1-*/`, each with a SUMMARY.txt): `win-r1-cargo` windows and linux both EXIT=0, 29 tests passed; `win-r1-m7861` killed on Windows (2 failed: the store and backup link refusal tests); `win-r1-m7866` killed (2 failed: the store link refusal test and the stay-in-place swap); `win-r1-m7867` killed (1 failed: the backup link refusal test). Those logs are for the round-1 code; the line numbers in them are round 1's.
- Round 2 requests, validated by `validateRequest` (`judge/ci/request.mjs`), under `windows/`: `cargo.json` (windows + linux, 12 expected tests incl. the linked-`loom.db` test; `testFilter` 3), `m7861.json`, `m7866.json`, `m7867.json`, `m7869.json` (Windows-only). Validator output: `cargo expectTests=12 testFilter=3 []`, `m7861 expectTests=2 testFilter=1 []`, `m7866 expectTests=1 testFilter=1 []`, `m7867 expectTests=1 testFilter=1 []`, `m7869 expectTests=1 testFilter=1 []`. The rename-shape tests and the POSIX unit tests are POSIX-only (`cfg(unix)`), so Windows never runs them.
- Round 2 results (source `a72870bf0`, code `ad728bd42`; each collected with `collect.mjs --snapshot <sha>` into `win-r2-*/` with a SUMMARY.txt; run tags `f7c02809-r2-<name>`, requests under `windows/`):
  - `win-r2-cargo`: 12 of 12 expected tests ok on windows (30 passed, 0 failed) AND linux (34 passed, 0 failed), including `a_loom_db_that_is_a_link_is_refused_with_its_own_reason` on Windows.
  - `win-r2-m7861` (Windows identity compare ignored): killed on Windows at `pin_tests.rs:741` in the store and backup link tests (the junction away-and-back on the new code), 2 failed.
  - `win-r2-m7866` (store verdict discarded): killed at `:125` (stay-in-place swap) and `:741` (store link test), 2 failed.
  - `win-r2-m7867` (backup verdict discarded): killed at `:951` (linked `loom.db` refused at the wrong stage) and `:741` (backup link test), 2 failed.
  - `win-r2-m7869` (linked `loom.db` not refused): killed at `:946` (the `unreachable!` "a loom.db that is a link was accepted"), 1 failed.
  - Line numbers are the round-2 `pin_tests.rs` of `ad728bd42`; the round-3 test edits below moved them, and no Windows run was made on round 3.

## Round 3 (final records round; test edits in `pin_tests.rs` and `real_home/tests.rs`, records in the decision record)

- Rename-shape premise: `is_database_of` (POSIX) now needs the opened path's parent AND the held file unmoved (`has_moved` false); `assert_premise` also requires the held file moved once the path led home again (rename shape only). The path alone says "other home" in the rename shape whichever file was opened. The store and backup premise tests share `premise_hooks`/`assert_premise`.
- Fail-closed lookup: `real_home::tests::opened_in_home_tests::a_database_whose_place_cannot_be_looked_up_is_refused` (an in-memory database: no path) expects a refusal. The third assert of the pin test now says what it checks (POSIX ignores the home argument).
- Windows: `is_database_of`'s parameters lost their underscore prefix (the Windows branch is unchanged in meaning). This host ran `cargo check -j 2 --locked -p loom --all-targets` for the Windows build: exit 0, no warnings (its log names this host's worktree path, so it is not committed). No new Windows test run was made; the Windows-reachable change is a rename of two parameters and a `let _ =` on the unused one.
- Box legs on `a99705629` (code and tests; later commits add logs and this README only), Linux. Logs `box-r3-*`; every one has no `error[E`. `box-r3-fmt-1` was red (a long signature, fixed by `a99705629`); `-2` green.

| Leg | Log | Result | Disk free GiB |
| --- | --- | --- | --- |
| fmt | `box-r3-fmt-2` | exit 0 | 152.1 |
| clippy | `box-r3-clippy-1` | exit 0 | 153.8 |
| control (`boot::`, `real_home::`, `stopping::`, `shutdown_marker::`, `backup::`; `LOOM_TEST_NO_SKIP=1`) | `box-r3-control-1` | 123 passed | 142.2 |
| loom-store | `box-r3-test-store` | exit 0 (lib 1217 passed) | 141.9 |
| xtask | `box-r3-xtask` | exit 0 | 137.5 |

| Mutant | Mutation | Kill | Disk free GiB |
| --- | --- | --- | --- |
| m8085 | POSIX lookup errors accepted (`has_moved().map_or(true, ..)` and `dir.map_or(true, ..)` in `opened_in_home`) | `real_home/tests.rs:560` (`a_database_whose_place_cannot_be_looked_up_is_refused`), 1 failed | 138.7 |
| m8086 | store opened BEFORE `guard("the DB open")` (`db_thread.rs`): the handle holds the claimed home's file whichever way the path leads | `pin_tests.rs:897` in the rename-shape AND link-shape store premise tests ("the database was not opened in the other home": the premise lines, which is where this mutant is meant to die), plus `:741` in the two store refusal tests; 4 failed | 140.5 |

Mutant ids used this round: m8085, m8086; m8087 to m8094 are released. Both patches are in `mutants/` and each mutant leg ran in its own target folder. All box targets and checkouts were removed afterwards (`box-r3-clean`, 155 GiB free).

## Round-1 box logs

The ~20 round-1 logs (`box-*` without `r2` in the name: `box-clippy-*`, `box-control-1`, `box-fmt-*`, `box-handle-*`, `box-test-*`, `box-xtask-3`, `box-mutant-*`, `box-final-*`) each name the commit they ran in their second line. Every one of those commits (`b54f412c8` to `4e0d64c94`) carries the SAME `leg.sh` and, from `cf3a05961` on, the SAME m7860 patch, preserved byte-identically as `leg-r1.sh.txt` and `mutants/m7860-posix-identity-compare-ignored-r1.patch.txt` (their blob ids equal those of the round-1 commits). `ad728bd42` rewrote `leg.sh` and `mutants/m7860-posix-identity-compare-ignored.patch` in place for round 2, so read a `box-*` log without `r2` against the `-r1` copies, and a `box-r2-*` or `box-r3-*` log against the plain files. Round-1 logs are about the round-1 code (the POSIX parent compare without `HasMoved`).
