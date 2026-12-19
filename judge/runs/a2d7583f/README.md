# a2d7583f: resolveAgentSpawn for the Rust start path (P8-5 3c-4b-2b-2)

Scope and verdicts: `docs/decisions/a2d7583f-resolve-agent-spawn.md`; cutover notes: `docs/cutover-notes.md`, "loom: resolveAgentSpawn". Every box leg ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (Linux only, `--locked`, a fresh `git archive` of the committed tip, nice 10, TMPDIR outside the checkout). Logs are verbatim; a failing log is kept next to the log of its fix. There are three rounds: the port, a merge of `rust-port` (fc7cc11d), and the fix round after the CR and RPR reviews.

## Round 1: the port (crates last edited at `552b48b2e`)

| Log | Tip | Result |
|---|---|---|
| `fmt-1.txt` | `f8e4b1538` | EXIT=1, the first format diff (kept; fixed by hand from this log) |
| `fmt-2.txt` | `9ce4c4b1a` | EXIT=0 |
| `fmt-3.txt` | `dc4f6aa6c` | EXIT=0, crates identical to `552b48b2e` |
| `clippy-1.txt` | `9ce4c4b1a` | EXIT=101, `filter_map_bool_then` in `resolve_profile_capabilities` (kept; fixed in `552b48b2e`) |
| `clippy-2.txt` | `552b48b2e` | EXIT=0 |
| `test-1.txt` | `552b48b2e` | EXIT=0, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`, 3553 passed, 0 failed |
| `xtask-1.txt` | `b351a5414` | EXIT=0, `cargo --locked xtask ci` |
| `mutants-1.txt`, `mutants-2.txt` | `5b37792b7` | m6595-m6606 all KILLED with a control (below) |

## Round 2: merge of `rust-port` (fc7cc11d)

| Log | Tip | Result |
|---|---|---|
| `xtask-2.txt` | `b68a8c89b` | EXIT=0 |
| `test-2.txt` | `b68a8c89b` | EXIT=0, 3566 passed, 0 failed |

## Round 3: the fix round (`713486b78`)

Changes: the codex and assistant refusals apply on a fresh mint only (m6623), `check_spawn` ignores the profile under `force_plain` (m6624), `choose_harness` uses the one `harness_is_set` (m6625), the harness layers are read after the grants check, a store failure is tested (m6626), and `from_schedule` takes `Option<&str>`.

| Log | Tip | Result |
|---|---|---|
| `fmt-4.txt` | `d9cfe914d` | EXIT=1, five wrap diffs (kept; fixed by hand) |
| `fmt-5.txt` | `713486b78` | EXIT=0 |
| `clippy-3.txt` | `713486b78` | EXIT=0, `-D warnings` |
| `test-3.txt` | `713486b78` | EXIT=0, 3572 passed, 0 failed (summed from every `test result:` line) |
| `xtask-3.txt` | `713486b78` | EXIT=0 |
| `mutants-3.txt` | `713486b78` | m6623-m6626 all KILLED with a control (`mutants-fix.json`) |

## Mutants

Each runs ONE filtered `cargo test` on the mutated source after a control of the same filter on the unmutated tree (`ran=1 failed=0`). The "how" column says what the failing test did: an ASSERTION is a failed `assert`; `ok()` is a panic in the test helper `ok(&case)`, which panics when the resolution returns an unexpected `Err` (so the kill is the refusal appearing where the test expects none, not an assertion about a value); `refusal()` is the mirror helper, which panics when the expected grant refusal does not appear.

| Id | What it breaks | Killed by | How |
|---|---|---|---|
| m6595 | a resume or recycle still runs the grants check | `a_diverging_explicit_role_refuses_a_carried_grant_unless_the_check_is_skipped_by_name` | ok() |
| m6596 | a human authority does not skip the check | the same test | ok() |
| m6597 | the check reads the stripped grants, not the agent row's | `a_role_less_agent_with_its_own_grants_cannot_be_minted_as_a_worker_even_when_forced_plain` | refusal() |
| m6598 | an elevated profile role is not clamped | `profile::resolve::tests::only_manager_worker_and_assistant_survive_the_profile_role_clamp` | assertion |
| m6599 | the profile role beats the explicit one | `the_role_is_the_explicit_one_else_the_clamped_profile_role_else_none` | assertion |
| m6600 | the profile allow delta is not layered | `the_profile_allow_is_layered_in_order_and_the_baseline_is_always_present` | assertion |
| m6601 | the baseline allow is not unioned back | the same test | assertion |
| m6602 | the worker boot-cycle pin is dropped | `only_a_worker_or_assistant_boot_cycle_target_is_pinned_to_auto` | assertion |
| m6603 | a forced-plain spawn still looks up the profile | `the_bound_profile_confers_its_role_and_a_forced_plain_spawn_never_reads_it` | assertion (round 1 only; see below) |
| m6604 | a diverging locked role keeps the skills subset | `a_skills_subset_is_dropped_when_a_locked_session_role_diverges_from_the_profiles` | assertion |
| m6605 | a default codex ignores the compat skip | `a_default_codex_stays_on_claude_for_a_profile_codex_cannot_honour_and_says_why` | ok() |
| m6606 | a transcript-root role keeps a resolved codex | `a_resolved_codex_for_a_transcript_root_role_is_forced_to_claude_and_its_provider_dropped` | ok() |
| m6623 | the codex and assistant refusals apply on an `ExistingRow` again | `a_resume_or_a_recycle_resolves_a_codex_worker_and_a_fresh_mint_is_refused` | ok() |
| m6624 | `check_spawn` no longer ignores the profile under `force_plain` | `a_forced_plain_spawn_ignores_a_profile_it_is_handed_and_judges_the_grants_without_it` | ok() |
| m6625 | an empty-string profile harness counts as set | `an_empty_string_profile_harness_is_no_harness_and_the_default_applies` | assertion |
| m6626 | a failed profile read is swallowed | `a_profile_read_that_fails_refuses_the_spawn_and_a_forced_plain_spawn_never_makes_it` | assertion |

**m6603 after round 3:** `check_spawn` now filters the profile itself, so mutating `bound_profile_id` alone no longer changes the resolution and the round-1 killing test no longer discriminates. The wrapper's "a forced-plain spawn never reads the row" is pinned by `a_profile_read_that_fails_refuses_the_spawn_and_a_forced_plain_spawn_never_makes_it` (a renamed `profiles` table: the normal spawn fails with `ResolveError::Store`, the forced-plain one succeeds). Round 4 re-ran m6603 against that test: KILLED, by `?` propagation (below).

## Windows

- `win-w1-1/`: **PRE-FIX, superseded, kept.** The Lead's run 48176315504 of `request-cargo-1.json` on `a38e4837b` (tree `b857cc115`): windows and linux EXIT=0, 25 tests passed each, 0 failed. It predates the round-3 crates, so it says nothing about them.
- `request-cargo-2.json` (windows + linux, `loom`): 6 filters, 11 `expectTests` as full paths, for the round-3 tests and the three store-backed tests. It passes `validateRequest`, every `expectTests` name is `ok` in `test-3.txt`, and every filter matches at least one test there (19, 1, 1, 1, 1, 1). The Lead ran it (see `win-w2-2` below). `request-cargo-1.json` (14 names) also still matches `test-3.txt` in full (every name `ok`, filters 19, 4, 1, 2, 1, 1, 1).

- `win-w2-1/` and `win-w2-2/`: **the evidence for the final crates.** The Lead's runs on `0878dc1a3` (tree `0a23fe0a8`; its `crates/` are byte-identical to `713486b78`, and every commit after it touches only `docs/` and `judge/runs/a2d7583f/`):
  - `win-w2-1`, run 48180265934, `request-cargo-1.json`: windows and linux EXIT=0, 29 passed, 0 failed each.
  - `win-w2-2`, run 48180356724, `request-cargo-2.json`: windows and linux EXIT=0, 24 passed, 0 failed each.
  - These are whole-filter counts (every test the filters match), not the `expectTests` counts; the `expectTests` names were checked against `test-3.txt` above.

## Round 4: docs-only (`afdfa8e32` and later)

`crates/` is frozen (the Windows-tested tree is the landing tree). The one leg:

| Log | Tip | Result |
|---|---|---|
| `mutants-4.txt` | `afdfa8e32` | m6603 re-run with the filter `a_profile_read_that_fails` (spec `mutants-fix2.json`, leg `mutants-fix2`): control `ran=1 failed=0`, mutant `KILLED ran=1 failed=1` |

**m6603's verdict, honestly:** killed, but NOT by an assertion. The log shows only `FAILED`: the harness filters out the failure text. By the code, the test's last step is `let plain = resolve(&store, &bound, None, true, ...).await?;`, and with the mutant the forced-plain spawn reads the renamed `profiles` table, so `ResolveError::Store` propagates out of the test through `?` and the test returns `Err`. That reading is from the code, not from a printed `Error:` line (the same gap f11011ce noted for `mutate.mjs`).

## Not covered

- Windows ran the filtered tests of the final crates (`win-w2-1`, `win-w2-2`), not the whole workspace, and no mutant ran on Windows. The code has no `cfg`, no path and no shell, and the integration test uses `CARGO_TARGET_TMPDIR`.
- `HumanAuthority::from_human_rest` and `from_schedule` have no real caller (the REST route and the scheduler are not ported); the seam is parity with TS's bool plus greppable constructors, pinned by its own tests only.
- The fan-out record is read from a planted `app_meta` row, not one the migration wrote.
- No mutant on: the fan-out parse (plain tests), the `CapabilityFacts` default (a test), the harness-layer read order (an integration test, `the_harness_layers_are_read_after_the_grants_check_so_a_failed_read_cannot_mask_a_refusal`), the empty-string coercions of the model and the prompt, the project-over-platform layer order, `resolve_profile_capabilities`' order.
- `harness_default_for_role` is checked against hand-copied vectors of the TS function (config.ts:2438), not against its output.
- The TS decision records other than 6f09b933 and f11011ce were read as guard extracts and cited comment lines, not whole record files.
- The caller of `ExistingRow` (the resume service, `5e4b0230`) does not exist, so "a resume reads only the permission" is the reference's behaviour (service.ts:5291-5302, :5373) pinned by tests of the resolution, not by a Rust resume.
