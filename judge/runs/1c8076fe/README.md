# Card 1c8076fe: loom-store runs, usage samples and run events repositories (aggregate 12, P8-1 split)

Scope: `crates/loom-store` (`runs`, `run_usage`, `usage_samples`, `session_usage`, `run_events`; `repo::json_or_null`; `testing::sample_usage`) and `crates/loom-contract` (`run`, `usage`). TS reference: this worktree's `packages/daemon/src/db.ts` 7191 to 7667. Behaviour differences, named gaps and decision verdicts: `docs/cutover-notes.md`, section "loom-store: runs, usage samples and run events (aggregate 12, card `1c8076fe`)". Approved plan: Lead gen 539 (contract types in scope, `insert_run_idempotent` yes, `insert_run_capped` no, `clear_usage_samples` ported).

Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10). Linux only on the box. **No cargo ran on this Windows host except one RAM-gated `cargo check -j 2 -p loom-store -p loom-contract --tests`** before the first commit (green). The Windows leg is the Lead's: `request-cargo.json` (16 expected tests as full `module::tests::name` paths, 6 testFilter substrings, each expected path contains at least one filter).

Commit `LEGS` (974d6c391) = the commit the fmt, clippy, test, xtask, mutants and slice legs ran at (the one that reads the sample row back without a tuple). The tip differs from it only by files under `judge/runs/1c8076fe/` and by a seeded-bug commit and its exact revert (see the contract rows): `git diff LEGS TIP -- crates docs Cargo.toml Cargo.lock xtask packages` is empty.

| File | Commit | What it shows |
| --- | --- | --- |
| `fmt-red-1.txt` | `381a81e65` | `cargo fmt --check` RED: 22 rustfmt diffs in the first cut (applied by hand from this log) |
| `fmt-green-at-48e25712.txt` | `48e25712d` | the same check green after those edits |
| `clippy-1.txt`, `clippy-red-1.txt` | `48e25712d` | `clippy -D warnings` RED, one error (`type_complexity` on a nine-field tuple in a test). Two runs of the same leg: a first chain I started wrongly (it was backgrounded inside a subshell and I believed it dead) kept running and finished alongside the second, so two box legs overlapped for a few minutes; both are red with the same single error |
| `fmt.txt`, `clippy.txt`, `test.txt`, `xtask.txt` | `LEGS` | fmt, `clippy -D warnings`, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast`, `cargo xtask ci`: all EXIT 0 |
| `mutants.json`, `mutants.txt` | `LEGS` | mutants m6303 to m6314: green controls (16, 5, 7, 7, 4 tests, 0 failed) and all 12 KILLED by assertion, except m6313 whose kill is the race test's `unwrap` on an insert error (the split claim makes a loser's insert fail on the unique index) |
| `contract-red.txt` | `e794a1415` | two seeded bugs in `loom-contract::usage` (`denominator >= 0.0`; `output_tokens: JsNumber(input)`): `the_ratio_is_none_unless_the_denominator_is_positive` and `a_whole_sum_prints_without_a_fraction_and_a_ratio_of_one_prints_one` FAIL |
| `contract.txt` | `17b6db865` | the same 4 contract tests green after the exact revert |
| `slice-compare.txt` | `LEGS` | `slice-compare` built in the tree: EXIT 0, 105 responses compared, 105 raw-text equal, 0 differ |

## Round 2: `fail_run` follows primary's terminal guard (Lead fold-in, card 60a8acd0)

`fail_run` / `run_fail` now carry `AND status NOT IN ('completed','timed_out','cancelled')` and return whether a row changed; `failed` stays overwritable. Test: `runs::tests::a_failure_leaves_a_completed_timed_out_or_cancelled_run_alone_and_overwrites_a_failed_one` pins both sides and the `bool`. Everything above was re-run at `LEGS2` (73c3c0ca3) with the `r2-` prefix; the round-1 logs above stay as they were (they ran against the old unconditional UPDATE, whose test is replaced). The tip differs from `LEGS2` only by evidence files, a seeded-bug commit and its `git revert`.

| File | What it shows |
| --- | --- |
| `r2-fmt.txt`, `r2-clippy.txt`, `r2-test.txt`, `r2-xtask.txt` | fmt, `clippy -D warnings`, `LOOM_TEST_NO_SKIP=1 cargo test --workspace`, `cargo xtask ci`: all EXIT 0 at `LEGS2` |
| `r2-mutants.txt` | m6303 to m6314 again: green controls, all 12 KILLED |
| `r2-store-red-no-terminal-guard.txt` | the guard clause removed (seeded commit `git revert`ed afterwards): 816 pass, the new test FAILS |
| `r2-slice-compare.txt` | slice-compare EXIT 0, 105 of 105 raw-equal |

## Round 3: review findings (RPR c0b41d1d)

Changes: `sum_key_tokens_since` / `sum_key_spend_since` return `JsNumber` (test serializes them: 12 is `12`); `RunTeardown.transcript_ref` is `Maybe<String>` with `Sets::set_maybe`; `json_text` moved to `repo.rs`; the race test asserts no racer errors instead of unwrapping (m6313 is now an assertion kill); the equal-cost ranking of byProject, byAgent, byTask and bySession is pinned both ways round (mutants m6325 to m6328); m6306's text follows the new teardown code; cutover-notes cite `e8039c9c`, server.ts :6668 and commit 571ec92ae and gain "What the Rust runs route owes". `request-cargo.json` swaps two expectTests for the two new tests (16 total, validated, every path contains a filter).

| File | Commit | What it shows |
| --- | --- | --- |
| `r3-fmt.txt` | `LEGS3` = 3c7656753 (the sums and tiebreak commit) | fmt RED: one test statement formatted by hand (fixed in the next commit) |
| `r3-clippy.txt`, `r3-test.txt`, `r3-xtask.txt`, `r3-slice-compare.txt` | `LEGS3` | clippy, test, xtask, slice-compare: EXIT 0 |
| `r3-mutants.txt` | `LEGS3` | m6326, m6327 and m6328 SURVIVED: the first tie test put the heavy row on the key that sorts last, which SQLite also lists first without the tiebreak |
| `r4-fmt.txt`, `r4-clippy.txt`, `r4-test.txt`, `r4-xtask.txt` | `LEGS4` = 7e764330d (final code) | all EXIT 0 |
| `r4-mutants.txt` | `LEGS4` | m6303 to m6314 and m6325 to m6328: green controls (17, 5, 8, 7, 4 tests), all 16 KILLED; m6313's kill is the test's own "no racer fails" assertion |

`LEGS4` is the code commit the `r4-` legs ran at; the tip differs from it only by files under `judge/runs/1c8076fe/`. slice-compare ran at `LEGS3` and was not re-run: the diff to `LEGS4` is test code only.

## Windows and Linux cargo run (final evidence)

`cargo-run-48002364354/` is GitHub run 48002364354 (trial commit 9700924fd, source tree a53a300c3, rust-port fb49f1401 plus tip 4acf81b71), collected byte-identically with `collect.mjs --tree`: Windows EXIT 0 and Linux EXIT 0, 45 tests passed and 0 failed on each, and all 16 `request-cargo.json` expectTests print `... ok` on both (checked against the two logs). It is the final Windows and Linux evidence for code commit 7e764330d. It supersedes the earlier run 47991241052, which covered the previous tree (the Lead holds that log); no earlier log of mine was removed. Primary's failRun fix (60a8acd0) landed as eaa9b0f25 and its SQL matches the ported text.

## Process notes

- Round 1: one `sed -i` on this README, against the edit-only rule.
- Round 1: two box clippy legs overlapped for a few minutes (see the clippy rows).
- Round 3: the new tie test was appended to `session_usage/tests.rs` with a shell heredoc, against the edit-only rule. The file content is what the commit shows; nothing else was written that way.

## Atomicity (gap inventory 3.1)

`insert_run_idempotent` is the only claim. `runs::tests::racing_claims_of_one_pair_insert_exactly_one_run_and_the_rest_read_it`: 8 racers released together, exactly one `Inserted`, seven `Existing` naming the winner, one row. `runs::tests::the_claim_split_into_lookup_then_insert_lets_every_racer_believe_it_may_start_a_run` is the split variant: all 8 see no run (the RED shape; only the unique index keeps the table to one row). m6313 rewrites the `Store` method as two calls and the race test fails.

## What these checks do not cover

- No REST route reads these repositories, so `slice-compare` proves only that nothing already ported regressed. The wire shapes (`42` not `42.0`, member order, `null` ratio) are pinned by serialization unit tests, not by a differential against the TS daemon.
- Linux only on the box; Windows is the Lead's `request-cargo.json` leg (a gap until it runs).
- Mutants are 12 source mutants on the store; the contract tests were shown RED with two seeded bugs, not with registered mutants (ids m6303 to m6314 were all used).
- A second process on the same database file is not exercised.
