# Card 1fea9e90: loom-store questions and credentials repositories

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only. Earlier evidence is never renamed or deleted; a log or patch that no longer matches the code is marked superseded here.

| File | What it shows |
| --- | --- |
| `box-mutant-cancel-red.txt` | RED for dropping the `AND state = 'pending'` SQL guard of `cancel`. It proves the Rust pre-check and the SQL guard **as a pair** (both run in one DB-thread job), not the SQL guard alone. |
| `box-mutant-pull-for-agent-red.txt`, `mutants/pull-for-agent.patch` | **Superseded (round 3).** The unbounded `pull_for_agent` and `pull_for_session` were dropped: the reference has no production caller (`crates/loom-store/NOT-BUILT.md`, "Dropped"). The bounded pull's own mutant is `box-mutant-pull-bounded-red.txt`. |
| `mutants/answer.patch`, `mutants/cancel.patch` | **Superseded (round 3)** as patches: `answer`/`cancel` changed signatures, so their context no longer applies. Their logs stay as the round-2 record; the round-3 patches are `answer-r3.patch` and `cancel-r3.patch`. |
| `mutants/credential-route.patch`, `box-r3-mutant-credential-route-red.txt` | Round 3: neutralises the `provision_target` term of `answer_credential`; `a_credential_answer_of_the_wrong_route_is_refused_without_a_write_or_a_delivery` goes RED. |
| `mutants/answer-r3.patch`, `box-r3-mutant-answer-r3-red.txt` | Round 3 re-run of the answer guard mutant: `racing_answers_...` RED. |
| `mutants/cancel-pair-r3.patch`, `box-r3-mutant-cancel-pair-r3-red.txt` | Round 3 cancel mutant, pre-check and SQL guard dropped together: `racing_cancels_...` RED. |
| `mutants/cancel-r3.patch`, `box-r3-mutant-cancel-r3-red.txt` | Round 3: the SQL guard dropped alone. **The log is GREEN (EXIT 0): the mutant survives**, because the Rust pre-check and the guard run in one DB-thread job and cover each other. Kept as the finding behind the pair wording above, not as a control. |
| `mutants/pull-bounded.patch`, `box-r3-mutant-pull-bounded-red.txt` | Round 3 re-run on the bounded pull alone (the unbounded pulls are gone): `racing_bounded_pulls_...` RED. |
| `box-r4-api-names-red.txt`, `box-r4-*.txt` | Round 4: `AnsweredVia` and `CancelledBy` were not re-exported, so a downstream crate could not name them. RED: the external test `tests/question_api_names.rs` alone fails to compile (E0432). The fix is the `lib.rs` re-export; the other `box-r4-*` logs are the final legs (fmt, clippy, test, xtask), all EXIT 0. |
| `box-r3-fmt-red-1.txt`, `box-r3-clippy-red-1.txt` | Round 3 RED: one rustfmt diff, one `needless_option_as_deref`; both fixed in later commits. |
