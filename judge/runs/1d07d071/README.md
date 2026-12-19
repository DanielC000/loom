# Card 1d07d071: loom-store companion repositories

Every log is a `judge/runs/1d07d071/leg.sh <commit> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox` (fresh `git archive`, `--locked`, `nice 10`, `TMPDIR` outside the checkout, box `MemAvailable` at least 6815744 kB), scrubbed by gated-run. The legs in the log table are Linux. The two Windows runs are in the next section.

Judge mutants m5180-m5199 stay reserved and UNUSED: no Rust-target scenario reaches these tables until the companion routes land. The mutants below are crate-local, run by `judge/tools/store-companion-mutate.mjs`.

## Windows (GitHub runner, run by the Lead, `cargo test` of `loom-store` and `loom-contract`)

Both were collected with `judge/ci/collect.mjs --tree` (the source tree is the attested value; completeness is unchecked, as `SUMMARY.txt` says). Each log is under the folder named below.

| Folder | Run | Verifies | Result |
| --- | --- | --- | --- |
| `win-a/` | 47604682237 | tree `817156e60481997dbf59564d6753a68017e1daf7`: a trial merge of `df1388ea0` onto rust-port, with `docs/cutover-notes.md` left conflicted | EXIT 0, 681 passed, 0 failed, 0 ignored; the 97 companion tests and the migrate oracle test among them |
| `win-b/` | 47607528703 | tree `8563278556023c5313283322f5e001e74ea6ed35`: trial merge `21874c751` of the fix tip `58b188b33` onto rust-port `08c69336c` | EXIT 0, 686 passed, 0 failed, 0 ignored; all five expected tests ok: `lockout::tests::extreme_stored_values_saturate_instead_of_overflowing`, `companion_bindings::tests::only_a_taken_route_is_an_answer_any_other_constraint_failure_is_an_error`, `companion_pairing::tests::the_verifier_runs_once_inside_the_transaction_with_the_stored_salt_and_hash_and_the_presented_secret`, `companion::tests::a_radix_literal_that_overflows_a_double_is_infinity_so_non_numeric`, `migrate::tests::the_shared_telegram_predicate_agrees_with_the_migrations_former_finiteness_check` |

The commits after `58b188b33` (this index and the collected logs) are docs and logs only. The Windows runs verify a merge with rust-port, not the branch tip itself.

## Tips and what changed between them

| Commit | What it is |
| --- | --- |
| `dc94b1d90`, `a8df9b1aa` | the group A and group B repositories |
| `32592ab09`, `9b69b25c2` | rustfmt of those (the box's own patch) |
| `60eab1c6b` | adds the migrate oracle test: `crates/` differs from `9b69b25c2` by that one test file |
| `335832e71`, `682d541b2` | the xtask `mint` rename and the voice test helper rename, then rustfmt: the disclosed renames and fmt only |
| `df1388ea0` | docs and logs only (the Windows-run commit) |
| `be5f077f4` | forward merge of local `rust-port`; `docs/cutover-notes.md` conflicted and kept both sides |
| `06c388e82`, `bd6dd2b3c` | the fix round: verifier argument order, extended unique code, saturating lockout, overflow vectors, tests and mutants, then rustfmt |
| later commits | docs, logs, and `judge/` tooling only (the window-edge mutant anchor, the single-mutant leg) |

## Logs

| Log | Tip | Result |
| --- | --- | --- |
| `fmt-red-1.txt` | `f48392b9b` | RED: rustfmt diffs (superseded; kept as history) |
| `fmt.txt` | `32592ab09` | EXIT 0 |
| `fmt-round2.txt` | `335832e71` | RED: rustfmt diffs after the renames (superseded) |
| `fmt-round3.txt` | `682d541b2` | EXIT 0 |
| `fmt-round4.txt` | `bd6dd2b3c` | EXIT 0 |
| `clippy-1.txt` | `32592ab09` | EXIT 0 (group A) |
| `clippy-2.txt` | `9b69b25c2` | EXIT 0 |
| `clippy-3.txt` | `682d541b2` | EXIT 0 |
| `clippy-4.txt` | `bd6dd2b3c` | EXIT 0 |
| `cargo-test-companion-1.txt` | `32592ab09` | 59 companion and lockout tests ok |
| `cargo-test-companion-2.txt` | `9b69b25c2` | 105 ok |
| `cargo-test-migrate.txt` | `60eab1c6b` | 27 migrate tests ok, the oracle test among them |
| `cargo-test-workspace.txt` | `05383e520` | RED, EXIT 101: the gateway source guard `tier::tests::no_source_file_registers_a_route_outside_the_tier_module` flagged `..route(` in the voice tests (superseded; kept as history) |
| `cargo-test-workspace-round2.txt` | `682d541b2` | 1356 passed, 0 failed |
| `cargo-test-workspace-round3.txt` | `bd6dd2b3c` | 1391 passed, 0 failed |
| `xtask-ci.txt` | `05383e520` | RED, EXIT 1: 11 items named `mint` outside loom-authz (superseded; kept as history) |
| `xtask-ci-round2.txt` | `682d541b2` | `cargo --locked xtask ci` EXIT 0 |
| `xtask-ci-round3.txt` | `bd6dd2b3c` | EXIT 0 |
| `differential-green.txt` | `b7f0bae69` | `judge/tools/store-companion-compare.mjs`: PASS, 499 operations, 0 differences (TS `Db` vs Rust `Store`) |
| `differential-green-round2.txt` | `682d541b2` | PASS, 499 operations |
| `differential-green-round3.txt` | `bd6dd2b3c` | PASS, 499 operations |
| `differential-red-skip-clear-attempts-on-success.txt` | `b7f0bae69` | known-bad Rust tree: FAIL |
| `differential-red-grant-null-key-uses-equals.txt` | `b7f0bae69` | known-bad Rust tree: FAIL |
| `slice-compare-final.txt` | `bd6dd2b3c` | `slice-compare` built in the tree: EXIT 0, 109 responses compared, 105 raw-text equal, 0 differ |
| `mutants-all.txt` | `60eab1c6b` | 63 crate-local mutants: 63 RED, 0 alive (superseded by round 2, which covers 66; kept as history) |
| `mutants-all-round2.txt` | `bd6dd2b3c` | 66 mutants: 65 RED and 1 `ERROR` (the `lockout-window-edge-is-exclusive` anchor no longer matched after the saturating-lockout change) |
| `mutant-lockout-window-edge.txt` | tooling-only tip after `bd6dd2b3c` | that one mutant, anchor fixed: RED on `lockout::tests::failures_inside_the_window_accumulate_and_the_window_start_is_kept` |

So 66 of 66 mutants are RED, in two logs. Each is RED on its named test, and the tool counts a kill only when that test is among the failures.

## What no log covers

- The slice was not run at the parent commit: at the final tip it is entirely equal, so there is no red row to attribute.
- The companion routes are not built, so no judge scenario reaches these tables; the differential is the store-level check.
- The real `loom_keys::verify_secret` is not used in a store test (loom-store may not depend on loom-keys, not even as a dev-dependency); the injected verifier is tested with a constant-time stand-in. The routes card owns the real-verifier test (see the obligations in `docs/cutover-notes.md`).
