# Card ab999655: loom-session's `plan_drain` and `plan_insert` (P8-5 card 1)

Legs ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's (`request-cargo.json`, tree of the tip below). No cargo ran on the Windows host.

Code tip: `8890f84c256d44a3c6da55bf25560edaba5e18a7` (fix round 1 after review 4c123415 on `0922f3d46`). Later commits change only this folder and, in `bd21c237f`, comments and doc cites (`git diff 8890f84c2 bd21c237f` touches only `///` lines in `entry.rs` and `plan_drain.rs` and two cites in `docs/architecture.md`; no logic). `git diff bd21c237f HEAD -- crates Cargo.lock docs` is empty. The first round's mutant and unit logs are kept as round-1 evidence (rows below); the other round-1 leg logs were overwritten by the `*-final.txt` of the code tip.

| Log | Tip | What it shows |
| --- | --- | --- |
| `mutants-a-final.txt`, `mutants-b-final.txt`, `mutants-c-final.txt` | round 1: `70342a814`, `eb897cfac`, `d5e17aa89` | Round-1 evidence, superseded by `mutants-final.txt` at `8890f84c2`: the 24, 15 and 4 mutants of the first round (m5902 in `-b` is the whole-check variant that `-c` re-runs as "alive dropped"), each KILLED. |
| `unit-first-tip.txt` | round 1: `46683f5b3` | Round-1 evidence: `cargo test -p loom-session`, 48 passed at the first tip. |
| `fmt-red-1.txt` | `46683f5b3` | RED, history: three rustfmt diffs in `plan_drain.rs` on the first tip, fixed by hand. |
| `fmt-final.txt`, `clippy-final.txt`, `unit-final.txt` | `bd21c237f` | All EXIT=0, re-run after the comment-only round. `unit-final.txt`: `cargo test -p loom-session`, 51 passed. |
| `xtask-final.txt` | `8890f84c2` | EXIT=0 (not re-run for the comment-only round). |
| `test-final.txt` | `8890f84c2` | `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast` (the `COMMAND:` line): 2502 passed, 0 failed, 0 ignored. |
| `mutants-final.txt` | `8890f84c2` | All 48 mutants, three controls green (`plan_drain::tests`, `entry::tests`, `plan_insert::tests`), each KILLED by a failing test. m5958, m5959 and m5963 (the kind checks) fail `plan_insert::tests::a_warning_never_reorders`, `plan_drain::tests::a_warning_from_the_same_sender_does_not_join_an_agent_run` and `plan_insert::tests::a_warning_from_the_same_sender_is_not_an_anchor`: those tests were red on the known-bad version, and before this round a deleted kind check failed no test. |
| `lockfile-check.txt` | `d5e17aa89` | `cargo metadata --locked` OK; `cargo update -p loom-session --locked` OK with `Locking 0 packages`: the hand-added `loom-session` entry is what the resolver writes. The later `cargo generate-lockfile --offline` step fails (EXIT=101, the box's offline index sees `pin-project-lite 0.2.17` yanked), so there is no fresh-resolution diff. `Cargo.lock` has not changed since. |

Mutant ids: m5858-m5869, m5886-m5897, m5902-m5916, m5955-m5957 and m5958-m5963, 48 in all, all used. Unused: none. `mutants.json` is the spec, one mutant per decision branch.

## `written_len` contract (what the caller passes)

`Entry::written_len` is TS `projectedWrittenLength(m, live.submitGeneration)` (`pty/host.ts` 1177), that is `annotatedMessageText(m, currentGen).length` (1155, the definition) in UTF-16 code units. It is computed at PLAN time with the `submitGeneration` BEFORE the submit increments it (the plan's calls are at 13444, 13455 and 13457, the write is `joinSubmittedText` at 13544, the increment `++live.submitGeneration` at 13833), and again on every `plan_drain` call; it is never cached at enqueue (card f41d6617). The drain adds `DRAIN_SEPARATOR_LEN` (12) per joined member with `saturating_add`.

## Decision verdicts

| Record | Verdict | Where |
| --- | --- | --- |
| eac3464d one-per-turn across senders, same-sender coalescing bounded by count and bytes | KEEP | `agent_run_len`; bounds are `DrainConfig` fields (the env overrides are read once by the boot caller, card 916002c3) |
| e01687ea leapfrog cap, match checked before the freeze | KEEP | `plan_insert` |
| 4458dd9e same-sender coalescing needs a real `senderId` | KEEP | `Entry::continues_run_with` (producer side stays in card 916002c3) |
| 8af2b9bd a requeued entry never joins a run | KEEP | `agent_run_len` |
| 73d5c34a a held entry is skipped as head and ends a run | KEEP | `plan_drain`, both runs |
| 5f825506 exhausted: one composer entry wherever it sits, shared predicate | KEEP | the `context_exhausted` branch |
| 66b78175, a9e4240f `proactive` equalised in both runs | KEEP | the predicate and `same_route_run_len` |
| 8f1d7912 the warning/legacy run is unbounded | KEEP | `same_route_run_len` |
| dacc6d9e `headInsert` skips the reorder | KEEP | `plan_insert` |
| 9e27f4d2 `giveUpHeldUntil` is restored across a restart | KEEP, and the reason for the UPDATE below | |
| 6439c51f the "system" sender carries no identity, applied inside enqueue so no caller can forget | UPDATE | TS applies it in `enqueueStdin` (11704); here `Entry::new` applies `sender_identity`, so an entry built any other way is the caller's bug (a struct literal can still set `sender_id` directly) |
| architecture.md `plan_drain(now: Instant, &Ready, ...) -> Deliver { range, fyi_bundle }` | UPDATE | `now_ms: u64`, `&Gates`, `Deliver { indices }`, no FYI bundle; `docs/architecture.md` rewritten in place. Epoch ms because an `Instant` cannot be rebuilt from a restored deadline; `indices` because the exhausted branch drains a non-head entry |
| the TS "every refusal is side-effect free" premise | UPDATE | decision-neutral: `isHumanSubmitHeld` clears an expired deadline (14916); that changes no decision and card 916002c3 owns it |
| held-FYI bundling (b9a7b5eb) | UPDATE | not in the plan (it needs the final turn text and `submitWritesNoBody`); card 916002c3 |
| ea77f71d, 21a281b6, 78e4b3f2, 4af5aefa (text annotation, tail memo, give-up text) | OBSOLETE here, not for the port | nothing in this card builds text; they bind card 916002c3's `written_len` producer |

## What the mutants do not cover

- The human-submit hold has a mutant at its deadline boundary (m5893); dropping its whole check has none (`the_human_submit_hold_ends_at_its_deadline` asserts it).
- The `route_key` equality inside `continues_run_with` is mutated only through the agent run (m5866); the reorder's own use of it is asserted by `a_different_route_or_proactive_flag_is_not_an_anchor` but not mutated separately, and likewise the `proactive` equality.
- The `saturating_add` overflow guards have no mutant (no test passes a `written_len` near `usize::MAX`).
- `utf16_len` is mutated (m5896); its callers' use of it is the caller's.

## Checks do not cover

- `plan_drain` is a pure function over a snapshot; nothing here runs against a PTY, the hook ingress, or the real queue. The text that makes `written_len` is not ported (card 916002c3).
- The Windows `cargo test` leg is not run. The crate is std only with no `cfg` code; the Windows-sensitive candidates are the UTF-16 length rows, `entry::tests::the_length_is_counted_in_utf16_code_units` and `plan_drain::tests::the_byte_bound_is_measured_in_utf16_units`, and the NUL route-key row `entry::tests::a_route_key_joins_channel_and_chat_with_a_nul_and_no_route_is_empty`; all three are in `request-cargo.json`'s expectTests.
- The EOL guard ran to a scratch path (first run failed on new LF files, repaired with its own `--fix`, re-run ALL PASS).
