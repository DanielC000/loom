# Card dc0dd22e: Rust project-memory trigger globs match in linear time

Compared against primary `da31a5834` (`perf(memory): match project-memory trigger globs in linear time`): `triggerGlobToPieces` / `triggerGlobMatches` in `packages/daemon/src/sessions/project-memory-recall.ts` (that commit's hunks at its lines ~786-860), test `packages/daemon/test/project-memory-trigger-glob-linear.mjs`. This worktree's reference copy predates it, so the line numbers cited are the primary commit's.

## What changed

- New `crates/loom-contract/src/project_memory/glob.rs`: `Glob::new` compiles pieces (literal, `?`, `*`, `**`, `**/` at a segment start, with the bare-leading-`*` auto-prefix), `Glob::matches` runs the bottom-up DP over (piece, position). Cost is exactly `pieces x (units + 1)`. `matches_counting_steps` is `#[cfg(test)]`.
- `recall.rs`: `Piece`, `glob_pieces` and the backtracking `matches_from` are deleted; `trigger_matches_kickoff` compiles the glob once and calls `Glob::matches` per token.
- Code units: the glob and the token are both `str::encode_utf16()` sequences, so a surrogate pair is two pieces / two positions, as in the TS (`string` indexing). Line terminators are `0x0A 0x0D 0x2028 0x2029` as numeric values, never literal characters.
- Tests (`glob/tests.rs`, in `crate loom-contract`): the TS 50-row table (40 rows plus 10 U+2028/U+2029 rows) ported verbatim and in order, with two `\r` rows of our own inserted after the `\n` pair (52 rows); a surrogate-pair table; the line-terminator predicate over `0..=0x2100`; a differential sweep over 1555 globs (length <= 4 over `a b / * ? .`) x 3906 tokens (length <= 5 over `a b / . \n`, including the empty one); the step guards (`pieces x (len + 1)` for the many-star input `x/(a*)^40 b` over `x/a^400`, and for five other shapes); and ONE production-path guard, `a_many_star_trigger_over_a_long_path_token_returns_false_through_the_production_entry` (`trigger_matches_kickoff` over that input). No wall-clock anywhere. The old golden test `trigger_globs_path_tokens_and_cited_keys_match_as_the_reference_does` is unchanged and still green.
- The sweep is REDUCED from the TS one (globs up to length 5 = 9331). The TS oracle is a copy of the OLD regex; the Rust oracle is a plain backtracker over the PARSED pieces, so it checks the DP but NOT the parser or the auto-prefix (m7304 is killed by the table only).
- The production-path guard is coarse, with no mutant: a reintroduced backtracker would hang that test, not fail an assertion.

## Semantic difference found in the OLD Rust matcher

It matched code POINTS (`chars()`), and its `**` and `**/` crossed any char including `\n`, `\r`, U+2028, U+2029; the TS `.*` stops at all four. Decision: PARITY with the TS, now done. Neither the code-unit nor the line-terminator difference is reachable through `trigger_matches_kickoff` (`extract_path_tokens` yields only `[A-Za-z0-9_.-/]` tokens; `Glob` is `pub(super)` and has no other caller), so no recall result changes. Recorded in `docs/cutover-notes.md`.

## Decision verdicts

- Primary card `b11ae769` record (linear, not backtracking, glob matching) KEEP. The TS guard that `pathGlobToRegExp` (deny-glob matching) and the trigger matcher stay equivalent twins: DEFERRED to the deny-glob port, which should reuse `Glob`. The Lead files that card.

## Evidence (judgebox, Linux only; fresh `git archive`, `--locked`)

| Leg | Commit | Result | Log |
| --- | --- | --- | --- |
| `LOOM_TEST_NO_SKIP=1` workspace test | `af5c64250b47da107d8f29dde59d90412cf47150` | EXIT=0, the 6 glob tests ok | `test.txt` |
| fmt --check | same | EXIT=0 | `fmt.txt` |
| clippy `-D warnings` | same | EXIT=0 | `clippy.txt` |
| xtask ci | same | EXIT=0 | `xtask.txt` |
| mutants m7301-m7308 | same | all 8 KILLED, control green (6 ran, 0 failed) | `mutants.txt` |

The legs above ran on the commit that holds the code, tests, `mutants.json` and `leg.sh`. A later commit (`c3b2c39cd`) added the production-path guard, so the affected legs were rerun on it:

| Leg | Commit | Result | Log |
| --- | --- | --- | --- |
| fmt --check | `c3b2c39cdb87deab47b6f0abcaddee7fe218c873` | EXIT=0 | `fmt-r2.txt` |
| clippy `-D warnings` | same | EXIT=0 | `clippy-r2.txt` |
| workspace test | same | EXIT=101: ONE failure, `resume::tests::recycle_settle::a_successor_that_never_confirms_raises_the_timeout_alert_and_a_late_ready_resolves_it_and_cancels_the_stale_question`; the 7 glob tests passed | `test-r2.txt` |
| workspace test, rerun | same | EXIT=0, 7 glob tests ok | `test-r3.txt` |

The red test is the one card `16c6d9b7` saw (code this card does not touch; routed to card `bd882a5e`). I did not reproduce it red at the parent commit and did not investigate it: an OPEN item, not a "pre-existing" claim. xtask and the mutants were not rerun: the production code is unchanged, and the only addition is one test (the mutants' filter now also runs it, which cannot un-kill a kill).

Windows and Linux hosted run 49078886101 (snapshot `4e52a0889cec7b212124056e91b9c5577abfbbe2`, source tip `5a2899d0c`, before `c3b2c39cd`): both OSes EXIT=0, 18 tests passed, 0 failed, `complete=yes`, `coverage=PARTIAL` (the listed package and filters only). Collected unedited into `gh/`. It ran the 6 glob tests and the golden test, not the new production-path guard.

## Mutants (`mutants.json`), each killed by assertion

| id | breaks | killed by |
| --- | --- | --- |
| m7301 | `*` crosses `/` | table, differential sweep |
| m7302 | `**` crosses a line terminator | table, differential sweep |
| m7303 | `**/` not optional | table, differential sweep |
| m7304 | bare leading `*` not auto-prefixed | table |
| m7305 | `?` matches `/` | table, differential sweep |
| m7306 | token read as code points (an astral char becomes one truncated unit) | the surrogate-pair table only |
| m7307 | `*` rescans the rest of the token (quadratic, counted in `steps`; same results) | the two step guards ONLY; the table and the sweep stay green, which is the point |
| m7308 | U+2028/U+2029 not line terminators | line-terminator predicate, table |

m7307 is a counted quadratic rewrite, not a literal re-introduction of unmemoised recursion: a mutant that really recursed would hang the test run. The step guards catch only a rewrite that changes the counted double loop or counts its own extra work: `steps += 1` sits in the loop header, so `steps == pieces x (n + 1)` for ANY per-cell body. m7307 is killed only because it counts its extra work; the guard does not prove the cost is the DP's, and it does not measure time.

## Windows request

`request-cargo.json` (tag `dc0dd22e-cargo`): package `loom-contract`; filters `project_memory::glob::tests::`, `project_memory::tests::`; 7 expectTests. Validated with `node judge/ci/plan.mjs --request` (2 jobs, windows + linux). Run by the Lead: see the evidence section.

Not covered: no wall-clock check (by design); no real recall over a daemon session start; the production-path guard has not run on Windows (the hosted run predates it).
