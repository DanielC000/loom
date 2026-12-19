# Card d08cadf8: a JSON null for any optional `wake_me` argument is `invalid_params`

All logs are judgebox (Linux only) runs through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of the named commit, `--locked`). Windows and Linux are the request `request-cargo.json` (tag `d08cadf8-cargo`), run by the Lead as GitHub Actions run 49065159825 (snapshot `6c76e838b20a3bbb6c674f12f9bde94bbb2cc978` of tip `786b48522`): both OSes EXIT=0, `wake_me::tests::` 16 passed, 0 failed, all 6 expectTests present. Collected unedited into `gh/` (`SUMMARY.txt`, `judge-windows-cargo/windows-cargo.txt`, `judge-linux-cargo/linux-cargo.txt` and their provenance files).

Code tip `3b43a8cb8d7c0c8d22bff71e887d960f58b29dec` (the commit after it adds only this README and the EOL-normalised logs).

| Evidence at the tip | Log |
| --- | --- |
| `cargo fmt --check`, clippy `-D warnings`, `cargo xtask ci`, all EXIT=0 | `fmt.txt`, `clippy.txt`, `xtask.txt` |
| `LOOM_TEST_NO_SKIP=1` workspace test, EXIT=0, 4460 passed, 0 failed | `test.txt` |
| m7257 KILLED by assertion (`ran=16 failed=1`), control (unmutated) `ran=16 failed=0` | `mutants.txt` |

## What changed

- All five `WakeArgs` fields (`delaySeconds`, `minutes`, `wakeAt`, `note`, `reason`) use the shared `not_null` of `handler.rs`. The reference schema (`packages/daemon/src/mcp/server.ts:819-823`) types every one `.optional()`, none nullable, so none stays nullable.
- Test `a_null_for_any_optional_argument_is_invalid_params_like_the_reference_schema_and_schedules_nothing`: per field, a `null` gives `invalid_params` (-32602) and `wake_list_for_session` equals the empty list (whole-value compare); no `wake_scheduled` event either.
- Recorded in `docs/cutover-notes.md` next to the other D14 `not_null` sites.

## Mutant

| id | what it breaks | killed by (assertion) |
| --- | --- | --- |
| m7257 | `minutes` loses `not_null` (a shifted placeholder field takes the attribute) | the null test: `assert_eq!(None, Some(-32602))` for `minutes` |

Not covered: the other four fields have no mutant of their own; the test loops over all five, but only `minutes` was shown red. The mutant spec's anchor is a one-line `old` text, with the placeholder field making the attribute fall onto it.

## Windows request

`request-cargo.json`: package `loom-mcp`, filter `wake_me::tests::`, 6 full expectTests, validated with `node judge/ci/plan.mjs --request` (2 jobs). Run green on Windows and Linux: `gh/SUMMARY.txt`, run 49065159825. It covers the `wake_me::tests::` filter only, not the workspace.

## Decision verdicts

`92c20eb9` (retired manager refused) KEEP, untouched. D14 of `76b538da` KEEP, applied.
