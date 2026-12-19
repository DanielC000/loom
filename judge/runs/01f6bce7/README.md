# Card 01f6bce7: `question_ask` on the Rust orchestration MCP

All logs are judgebox (Linux only) runs through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of a named commit, `--locked`). Windows is the requests `request-cargo.json` (tag `01f6bce7-cargo`, run 49014181875, green) and its successors below, pushed by the Lead.

## Tips and logs

Code tip `aa58785641e72e421e3b83e169bf8db90d51ae27` (the last commit with a Rust change; the README and the request come after it only in docs).

| Evidence | Log |
| --- | --- |
| fmt, clippy `-D warnings`, `cargo xtask ci`, all EXIT=0 at the tip | `tip-fmt-3.txt`, `tip-clippy.txt`, `tip-xtask.txt` |
| `LOOM_TEST_NO_SKIP=1` workspace test, 4315 ok, 0 failed, at `9687fd9335e2` (the tip before the mount test was reformatted; that commit changed whitespace only) | `tip-test2.txt` |
| mutants m7153-m7160, each KILLED, control 0 failed | `mutants-1.txt` (m7154, m7156-m7160), `mutants-2.txt` (m7153, m7155) |
| Windows and Linux cargo run 49014181875 of the Lead's trial merge `94338d2ff` of tip `6e58b2a9f` (the PRE-fix tip): both EXIT=0, 42 tests passed, 0 failed, 16 of 16 expectTests (snapshot `e795dbe465b7419b749e7f9006b8e34da3488f03`) | `gh-cargo/` |
| filtered Rust-target judge scenarios | `scen-rust-1.txt` (0 of 9 green, see below) |

Earlier logs kept as the record, not as evidence of the tip: `final-fmt.txt` (10 rustfmt hunks in the first version of the sources, fixed), `fmt-2.txt`, `final-clippy.txt`, `final-test.txt` (4314 ok at `1d0327d3a`, before the mount test existed), `final-xtask.txt`, `tip-test.txt` (a run of `1d0327d3a` started by mistake while a stale `index.lock` blocked the commit of the mount test), `tip-fmt.txt` (the mount test's one fmt hunk) and `tip-fmt-2.txt` (the same hunk again: the retry ran on the previous sha because the commit was blocked by the lock again).

## Fix round (RPR b15a056f: null arguments, store fault, whole-row assertions)

Final code tip `b55cd2145a0e0d21476085a2c5ecd93295193c9d` (the commits after it are this README and `request-cargo-2.json`). Windows is the request `request-cargo-2.json` (tag `01f6bce7-cargo-2`, 16 expectTests, the new null-refusal and whole-row tests among them), pushed by the Lead; not run yet. The Windows and Linux run `gh-cargo/` above is evidence for the PRE-fix tip only.

| Evidence at the final tip | Log |
| --- | --- |
| fmt, clippy `-D warnings`, `cargo xtask ci`, all EXIT=0 | `r3-fmt.txt`, `r3-clippy.txt`, `r3-xtask.txt` |
| `LOOM_TEST_NO_SKIP=1` workspace test: 4317 ok, 0 failed | `r3-test.txt` |
| mutants m7159, m7181-m7186, control (unmutated, 23 tests) 0 failed, each KILLED by an assertion | `r3-mutants.txt` |

Failure records kept, not evidence: `r2-fmt.txt` (rustfmt hunks in the first version of the new tests), `r2-fmt-2.txt` (the same hunks again: the commit was blocked by a stale `index.lock`, so the leg ran on the previous sha), `r2-fmt-3.txt` (two remaining hunks), and the earlier-tip green legs `r2-clippy.txt`, `r2-test.txt`, `r2-xtask.txt` and `r2-mutants.txt` (at `256dce06a`, before two null-test kills were changed from an `unwrap_err()` panic to an assertion; the same run showed m7186 MISBUILT, a spec error: `Option::<T>::deserialize` needs the trait in scope, fixed in `mutants.json`).

| id | what it breaks | killed by (assertion) |
| --- | --- | --- |
| m7159 | the notice cap admits one notice past the limit | `the_seventh_notice_in_an_hour_is_refused_and_the_sixth_is_not`: `assert_eq` of the whole TS text against `{questionId}` |
| m7181 | a null `type` is accepted | the null-argument test: `assert_eq!(.., Err(-32602))` on `type` |
| m7182 | a null `provisionTo.binding` is accepted | the same test, the nested case |
| m7183 | the filer column is stamped with the project id | `each_type_files_its_whole_row_...`: the whole 21-cell row differs in cell 1 |
| m7184 | a permission ask loses its requested expiry | the same test, the permission row differs in cell 11 |
| m7185 | a failed insert is a protocol error again | `a_new_ask_that_cannot_be_filed_leaves_...`: `Err(-32603)` against `Ok({error: STORE_FAULT})` |
| m7186 | `not_null` lets a null through for every optional argument | the null-argument test |

Each kill has its control in the same file: the unmutated tree ran 23 tests with 0 failed, then the mutated tree failed exactly one (`ran=23 failed=1`); `mutate.mjs` restores the source and checks its hash after each. The mutant tool does not record a separate rule-3 confirmation, so the pair is the mutated-red / unmutated-green record. The project-id mutant of the review could not be built as a wrong value: `questions.project_id` has a foreign key, so a wrong id fails the insert (and would be killed by the store-fault test, not by a value assertion); m7183 covers the unconstrained provenance column instead, and `project_id` itself is asserted correct in every row of the whole-row test.
Decision `6f8742f8` (strict arguments) KEEP, tested by `an_unknown_argument_or_type_is_a_schema_error_and_files_nothing`. `wake_me`'s `WakeArgs` null gap is card `d08cadf8`, untouched here.

## Fix round 2 (CR 654c3f89: one match, the guards inside the insert's job)

| Evidence | Log |
| --- | --- |
| Windows and Linux cargo run 49019424398 of the Lead's trial merge `280945f55` (snapshot `bc945d29d13a80a028e7e7106a478b4958a99a14`), 16 of 16 expectTests, EXIT=0 on both OSes. Evidence for round 1's code tip `b55cd2145`, NOT for the round 2 code below. | `gh-cargo-2/` |
| Round 2 code tip `127b93788cbf11417de97d93cdd8c20ea4033f8c`: fmt, clippy `-D warnings`, `cargo xtask ci` all EXIT=0 | `s4-fmt.txt`, `s4-clippy.txt`, `s4-xtask.txt` |
| `LOOM_TEST_NO_SKIP=1` workspace test at the same tip: 4384 passed, 0 failed | `s4-test.txt` |
| mutants m7208-m7211, plus m7153 and m7159 re-run on their new anchors, each KILLED with its same-file control (unmutated, 0 failed) | `s4-mut-a.txt`, `s4-mut-b.txt`, `s4-mut-c.txt` |
| Windows and Linux: `request-cargo-3.json` (tag `01f6bce7-cargo-3`, 16 expectTests, the new race, filing and boot-settle tests among them); not run yet | |

Failure records kept, not evidence: `s1-fmt.txt` (two rustfmt hunks in the new tests), `s2-fmt.txt`, `s2-clippy.txt`, `s2-test.txt` (green at `0ffd58057`, before the race test stopped using a second SQLite connection), `s2-xtask.txt` (red: `loom-mcp` may not declare `rusqlite`, only `loom-store` may), `s3-clippy.txt` (a temporary dropped while borrowed in the race test), `s3-xtask.txt` (the same build error), `s3-fmt.txt`.

- **One match.** `latest_matching_unresolved_settle_event` lives only in `loom-store/src/lineage.rs`; the copy in `loom/src/recover/late/shared.rs` is deleted and the boot settle imports the store's. Its tests are merged: the store test now also holds `other_reason` and `unrelated_after` (`resolved_since` was already there as "a later resolution"). A new boot test, `a_deferred_successor_files_no_resolution_for_a_halted_alert_or_another_successors_alert`, proves the settle reads that match.
- **The guards at filing (superseded in round 3, see below).** Round 2 passed a `FilingGuard` whose superseded flag came from the early read; round 3 removed it.
- **The race tests' seam is a job count** (`READS_BEFORE_THE_INSERT` and its siblings): the store thread is held after that job. If the early reads change, the ask finishes before the hold and the test panics instead of hanging; the tests are red against m7209, m7210 and m7212, which proves they hold the right point today. They do not prove the count stays right after a later change.
- **Post-insert faults** are a named residual (`docs/cutover-notes.md`, the row "A fault after the row is filed").

| id | what it breaks | killed by (assertion) |
| --- | --- | --- |
| m7208 | the boot settle matches by "latest unresolved alert" instead of the one function | `a_deferred_successor_files_no_resolution_for_a_halted_alert_or_another_successors_alert` (a resolution filed for a halted or another successor's alert) |
| m7209 | the superseded guard is not read inside the insert's job | `a_recycle_that_commits_between_the_early_read_and_the_insert_still_refuses_the_ask` |
| m7210 | the notice cap is not counted inside the insert's job | `two_concurrent_notices_one_below_the_cap_file_exactly_one` (round 2; that test is replaced in round 3, the mutant is re-run against its successor) |
| m7211 | the carve-out window (an unresolved-settle caller) is held to the superseded guard too | `a_predecessor_whose_successor_never_confirmed_start_may_ask_and_is_told_what_to_ask_for` and the carve-out test |
| m7153 | (round 2 anchor, the `FilingGuard` line, since replaced in round 3) the supersede cancels before the new ask is filed | the two supersede tests |
| m7159 | (moved to `loom-store/src/question_insert.rs`) the cap admits one notice past the limit | `the_seventh_notice_in_an_hour_is_refused_and_the_sixth_is_not` and the concurrent-notices test |

## Fix round 3 (CR 3faf52a0: the carve-out decided in the filing job, a held-thread notice race)

Code tip `0d15b02145cc12855ccd3231aa702605ea68b467` (the commits after it are this README, `request-cargo-4.json` and logs).

| Evidence | Log |
| --- | --- |
| Windows and Linux cargo run 49035704188 of the Lead's trial merge of `cbb226b6b` (snapshot `d7badc190ba4f1fc66cd0518d4e4f74ba095fa47`), 16 of 16 expectTests, EXIT=0 on both OSes. Evidence for the round 2 tip, NOT for the round 3 code | `gh-cargo-3/` |
| fmt, clippy `-D warnings`, `cargo xtask ci`, all EXIT=0 | `t2-fmt.txt`, `t2-clippy.txt`, `t2-xtask.txt` |
| `LOOM_TEST_NO_SKIP=1` workspace test: 4386 passed, 0 failed | `t2-test.txt` |
| mutants m7212, m7213 (new), m7210, m7209, m7211, m7153 (re-anchored), m7159, m7208 (re-run), each KILLED with its same-file unmutated control (0 failed) | `t2-mut-a.txt`, `t2-mut-b.txt`, `t2-mut-c.txt` |
| Windows and Linux cargo run 49040067921 (`request-cargo-4.json`, tag `01f6bce7-cargo-4`) on the Lead's trial merge `ee373aa00` of tip `db32c4d6d` onto rust-port `1643ae12a` (tree `9a3fb767`, snapshot `288f91f1b0811288e40c907372a840fc14ca4a5e`): EXIT=0 on both OSes, 16 of 16 expectTests, 0 FAILED. It tested the trial merge, not the branch tip alone. The Lead self-reviewed round 3; there was no CR re-review for that round | `gh-cargo-4/` |

Failure record kept, not evidence: `t1-fmt.txt` (three rustfmt hunks in the first version).

- **N1.** `Store::question_file(question, cap)` no longer takes a flag from the early read. In its one DB job it runs `unresolved_settle_successor` (the one store function) and `superseded_by_recycle`: a caller is let through only while the first returns a successor, and `Filing::Filed { carve_out }` hands that successor's id back, so the reply note is built from the in-job decision. The early reads stay only for the order of TS refusals. Test: `a_successor_that_reaches_ready_between_the_early_read_and_the_insert_closes_the_carve_out` (the thread is held after the early read, the successor is made ready, the ask is refused and files no row). Store level: `a_caller_in_the_unresolved_settle_window_is_admitted_with_its_successor_named_until_that_successor_is_ready`.
- **N2.** `two_concurrent_notices_one_below_the_cap_file_exactly_one` is replaced by `a_notice_that_commits_between_the_early_cap_read_and_the_insert_holds_the_cap`: it relied on `tokio::join!` scheduling, and even a held thread cannot order two real asks (the second's early cap read may or may not answer before the first's insert). The thread is held after the ask's early cap read at 5 notices, the 6th notice is committed by a raw insert while it is held, and the ask is refused. What it does not cover: two real asks racing, which `question_file` serializes by the one DB thread, shown at store level by `a_notice_is_refused_in_the_filing_once_the_cap_is_reached_and_not_before`.
- **N3.** The cap refusal is asserted by `assert_eq` of the whole text.

| id | what it breaks | killed by (assertion) |
| --- | --- | --- |
| m7212 | the in-job carve-out ignores a ready successor | `a_successor_that_reaches_ready_between_the_early_read_and_the_insert_closes_the_carve_out` |
| m7213 | the filing job is given no notice cap | `a_notice_that_commits_between_the_early_cap_read_and_the_insert_holds_the_cap` |
| m7210 | the notice cap is not counted inside the insert job (re-anchored) | the same test |
| m7209 | the in-job retirement check is removed (re-anchored) | the recycle race test and the ready race test |
| m7211 | the carve-out window is held to the retirement check too (re-anchored) | the carve-out tests |
| m7153 | re-anchored on the `store.question_file` line | the two supersede tests |

## Mutants (first round)

| id | what it breaks | killed by |
| --- | --- | --- |
| m7153 | the supersede cancels the old ask before the new one is filed | `a_new_ask_that_cannot_be_filed_leaves_the_ask_it_would_replace_pending` (a trigger makes the insert fail) and the supersede success test |
| m7154 | the unresolved-settle match admits a halted alert | `the_carve_out_closes_for_a_halted_alert_a_ready_successor_and_another_successors_alert` |
| m7155 | the carve-out ignores a ready successor | the same test |
| m7156 | a retiring manager is refused even in the unresolved-settle window | the carve-out admit test |
| m7157 | a notice is filed in the `answered` state | `a_notice_files_in_its_own_terminal_state_never_pending_or_answered` |
| m7158 | a permission ask with no action is accepted | `a_permission_needs_an_action_and_may_not_open_with_the_daemons_ssh_hold_prefix` |
| m7159 | the notice cap admits one notice past the limit (`<` becomes `<=`, the real TS comparison is `recent >= limit` to refuse) | `the_seventh_notice_in_an_hour_is_refused_and_the_sixth_is_not`: the 6th passes, the 7th is refused at exactly the cap |
| m7160 | an ask with `attachments` has them silently dropped | `an_ask_with_attachments_is_refused_and_files_nothing_while_an_empty_list_is_no_attachments` |

- **m7154 was re-meant.** The plan named "the carve-out admits other tools". `question_ask` is the only tool on this surface (`wake_me` is on the task surface and has its own retired-caller mutant, m7117, from card 587f6103), so there is no second tool to admit. It is now the event-only match admitting a halted alert (the one thing decision 92c20eb9 says the carve-out must exclude).
- **m7153 and m7155 were first BAD-SPEC** (`mutants-1.txt`): their `old` text spanned lines and the archive's line endings did not match it, so nothing ran. They were re-anchored on one line and run again (`mutants-2.txt`), both KILLED.
- Not mutated: the dispatch arm in `OrchestrationTools::call` (the mount test `a_manager_files_a_request_through_the_mount_and_a_worker_cannot_call_the_tool` fails if it is removed, but no mutant id was left for it).

## Deviations and gaps

- **Attachments are refused**, never dropped (Lead ruling). Follow-up card `8b8a72ed`. An empty `attachments` list is no attachments.
- **The five attachment scenarios are known deviation-red on the Rust target**, owned by `8b8a72ed` (listed with their sites in `docs/cutover-notes.md`). No scenario was skipped or edited.
- **The `question_asked` event `ts`** is the append's own clock, a few milliseconds after the question's `createdAt` (TS passes the question's time). `NewEvent` has no `ts`. The `detail` is byte-equal, `projectId` last.
- **No `question_ask` scenario is reachable end to end yet** (`scen-rust-1.txt`, 9 scenarios, 0 green): `GET`/`POST /api/questions...` answers 404 and `question_pull`, `requests_list`, `question_amend` and `question_resolve` are not served. The 9: `requests-decision-ask-answer-pull`, `requests-input-and-note-only-answers`, `requests-permission-and-credential-answers`, `requests-question-resolve-uses-the-owners-words`, `requests-cancel-amend-and-dismiss`, `requests-acknowledge-read-and-notices`, `requests-typed-ask-and-pull-contract`, `e2e-requests-linked-card-and-filer`, `rest-owner-message-episode-opens-on-the-composer-surfaces-once-at-park-and-is-closed-by-a-disposition`. They are the acceptance of the follow-up card that serves those reads. The card's own acceptance scenario (`b1-db-r17-resolved`) also waits on `recycle_me` (1a3ce834) and the halt and `recycle_reattempt` card (bd882a5e).
- The questions-changed signal is not sent (no listener yet).

## Windows request

`request-cargo.json` runs the filters `question_ask::`, `question_insert::`, `orchestration_mount::` and `lineage::tests::` on Windows and Linux and expects 16 named tests. Chosen as the most likely to differ by OS: the ones that boot a real store in a temp directory and copy the fixture database (every `question_ask` world), the trigger test (SQL on a file database), the two notice-window tests (ISO clock arithmetic), the credential test (the env-var deny list is case-folded), the carve-out tests, the per-lineage notice count, and the mount test (the real router). Not named but run: the rest of the 21 `question_ask` tests.

## Decision verdicts

`92c20eb9` KEEP (the carve-out is `question_ask` only, in the unresolved-settle window only; the event half is one function). `sha:8839da43` KEEP. `b13df292` KEEP. `sha:b89531d1` KEEP. `cb56cf80` not applicable yet (no idle watcher).
