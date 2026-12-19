# dc73ad7a: the startup prompt of a fresh claude start (evidence)

Every `.txt` log outside the `gh-*` folders is a judgebox (Linux) run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh` (a fresh `git archive` of the named commit). The `gh-*` folders are the Lead's hosted-runner runs (Windows and Linux), collected with `judge/ci/collect.mjs --snapshot`.

## The first cut and the Windows runs

| Folder | Run | What | Result |
|---|---|---|---|
| `gh-49001946937-cargo/` | 49001946937, snapshot 531353e11b4ee547ebc31f24de416ec28f73e931 (trial merge 674ea663, crates identical to c9f422f58) | `request-cargo-1.json`: 4 filters, 16 expectTests | Windows AND Linux: EXIT=0, 29 passed, 0 failed; expectok 16/16 on both |
| `gh-49001945393-scenarios/` | 49001945393, snapshot 8f5269b939df919223e20ebc280a0ccf85ec5c4b | `contract-manager-startup-text`, target rust | Windows AND Linux: EXIT=0, 1/1 |
| `gh-49008313105-cargo/` | 49008313105, snapshot 9b9c580537b0865e7cf97828e84afd1fd02dd219 (trial merge b7c9f8f3 = rust-port be00933b4 + 6a24741a5), tag `dc73ad7a-cargo-2` | `request-cargo-2.json`: 5 filters, 16 expectTests | Windows AND Linux: EXIT=0, 38 passed, 0 failed on both (the 16 named tests are in the filter; the Lead reported expectok 16/16 on both, and the collected SUMMARY records `complete=yes`) |
| `gh-49012366176-cargo/` | 49012366176, snapshot 305d1e76c3a3daff2bcd44d950d064d1d8d7a9c8 of tip 2376a3e87, tag `dc73ad7a-cargo-3` | `request-cargo-3.json`: the same 5 filters, 16 expectTests | Windows AND Linux: EXIT=0, 40 passed, 0 failed on both; expectok 16/16 on both |

`request-cargo-3.json` is the final round's request (the rooted-override tests added). It is capped at 16 expectTests, so three kickoff tests of `request-cargo-2.json` are not named in it (the resume of the same session id after an unready first run, the session name flag, the manager discovery event): they stay in the filter and ran green, but their named check was last made by cargo-2 (`gh-49008313105-cargo/`), unchanged since.

`request-cargo-1.json` carries no `tag`; the Lead pushed it with `"tag":"dc73ad7a-cargo"` added to its own copy (the collected SUMMARY shows that tag). `request-cargo-2.json` (the fix round's request, 16 expectTests with full paths) has a tag of its own, `dc73ad7a-cargo-2`; its run is collected above.

## The first cut on the box

| Log | Commit | EXIT | Note |
|---|---|---|---|
| `baseline-1.txt` | 62de69799 (cut base) | 1 | 18 recycle scenarios (the 8 `db-halted-recycle-*`, 2 `db-recycle-boot-*`, 6 `db-recycle-resolved-*`, 2 `db-recycle-a-wake-step-*`; a superset of the eleven): **0/18 green** |
| `baseline-2.txt` | 62de69799 | 1 | the kickoff set (5 scenarios): **0/5 green** |
| `check-1.txt` | 849b753c8 | 0 | `cargo check --workspace --all-targets --locked` |
| `test-1.txt` | 539e1c9eb | 101 | RED record: one test expected the discovery event without the `projectId` the store stamps (decision 9f7f2b50); the test was wrong, fixed |
| `fmt-1.txt` | b2c8d4e37 | 1 | RED record: ten rustfmt hunks in the new code, applied by hand |
| `fmt-2.txt`, `clippy-1.txt`, `test-2.txt` | 313c694c5 | 0 | `cargo fmt --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` (0 failures) |
| `scen-tip-1.txt` | 3a53b2bd2 | 1 | the kickoff set: **1/5 green** |
| `post-1.txt` | eb394f56e | 1 | the 18 recycle scenarios: **0/18 green** |
| `mutants-1.txt` | efe30b6a0 | 0 | m7119-m7128 all KILLED, each control green first |
| `xtask-1.txt` | 7d28dd230 | 0 | `cargo xtask ci` |

## The fix round (review df1d550e)

| Log | Commit | EXIT | Note |
|---|---|---|---|
| `check-2.txt` | 61f439023 | 0 | `cargo check --workspace --all-targets --locked` of the fix |
| `fmt-3.txt` | 6fe6899d1 | 1 | RED record: two rustfmt hunks in `kickoff.rs`, applied by hand |
| `fmt-4.txt` | 47a32832b | 0 | `cargo fmt --check` after them |
| `filtered-1.txt` | 61f439023 | 101 | RED record: four new tests wrong, not the code: the child's writes are DRAINED when read (a second read returns only new turns), and a setup profile role is dropped to a plain session (`profile_spawn_role`), so the role assertion was wrong |
| `filtered-2.txt` | 47a32832b | 101 | RED record: one test started an assistant, which is not ported (`AssistantNotPorted`); the case is replaced by the setup and auditor profiles |
| `filtered-3.txt` | 8b1e8328a | 0 | the kickoff, resume-doc, start-prompt, empty-kickoff, `wait_ready` and name tests: 35 tests, 0 failures |
| `clippy-2.txt` | 8b1e8328a | 0 | clippy `-D warnings` |
| `mutants-2.txt` | 8b1e8328a | 0 | m7122 (re-specced), m7127, m7146-m7151 all KILLED, each control green first |
| `fmt-5.txt`, `clippy-3.txt`, `test-3.txt`, `xtask-2.txt` | ee6008787 | 0 | the final tip: fmt, clippy, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` (4297 passed, 0 failed), `cargo xtask ci` |
| `mutants-3.txt` | ee6008787 | 0 | m7119-m7128 and m7146-m7151: all 16 KILLED, each control green first |
| `scen-tip-2.txt` | ee6008787 | 1 | the kickoff set: **1/5 green**, the same one passing as before (`contract-manager-startup-text`) |

Mutants of the fix round (`mutants.json`): m7146 the plan is never read for a manager or worker; m7147 the plan block is not passed to the composer; m7148 the resume doc path is not normalised; m7149 an empty kickoff is delivered; m7150 the session name is not passed; m7151 the discovery reason reverts to `no-supervisor`. m7122 was re-specced (the role predicate is now the one function `takes_plan_block`), so it is run again.

## The final round (a rooted or drive-prefixed resume-doc override is outside the vault)

| Log | Commit | EXIT | Note |
|---|---|---|---|
| `fmt-6.txt` | 312b9845a | 1 | RED record: one rustfmt hunk in `resume_doc.rs`, applied by hand |
| `mutants-4.txt` | 312b9845a | 0 | m7167 (rooted override treated as inside; new test `a_rooted_or_drive_prefixed_override_is_outside_the_vault` fails with `/v/etc/x.md`), m7148, m7146 all KILLED, each control green first |
| `fmt-7.txt`, `clippy-4.txt`, `test-4.txt`, `xtask-3.txt` | 457862ae4 | 0 | the final code tip: fmt, clippy `-D warnings`, `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked --no-fail-fast` (4329 passed, 0 failed), `cargo xtask ci` |
| `fmt-8.txt` | 4e6899749 | 0 | `cargo fmt --check` after the cite correction (a comment only; the other legs above stand for the code) |

The final tip's Windows and Linux run is `gh-49012366176-cargo/` above (the rooted-override tests ran on a real Windows host). The box also exercises both platforms' rules through the platform-parameterised function.

## The judge delta, measured

- **Recycle set (18): 0 -> 0.** Every one of them dies in the orchestration MCP tools (`wakesOf`, `worker_spawn`, the recycle) or a null tool answer, none on a missing kickoff, so this slice cannot move them; cards 587f6103 and 1a3ce834 can.
- **Kickoff set (5): 0 -> 1, unchanged by the fix round.** `contract-manager-startup-text` PASSES on Rust, on the box and on both hosted OSes: the whole startup prompt a manager's engine receives equals the reference's golden, byte for byte. `pty-manager-turn-without-a-vault-says-so-...` passes its manager half and dies at `worker_spawn` (MCP). `rest-busy-flag-rises-with-the-startup-turn-...` still reads `busy` undefined: the session list does not carry the live busy flag (not the kickoff). The two worker scenarios die at `worker_spawn` (MCP).
- The end-to-end proof of delivery is that golden, plus the crate-level fake-engine tests in `resume::tests::kickoff` (exactly once after ready, behind a message queued before ready, nothing for an agent with no prompt, nothing to a run that ended, nothing to a later resume of the same session id) and the plan-block tests over a real git repository (a manager and a worker-profile start deliver the escaped plan block; a plain start and a setup or auditor profile start deliver none).

## What is not covered

- The kickoff of a worker (the worker_spawn card dad971cb), a recycled successor's handoff, the memory digest (card 700606f3), the deploy note (card 5a43c478).
- No landed-mode footer wait, no plan-mode auto-heal wait, no startup mode climb, no MCP-handshake gate, no give-up recovery: Rust has none of these yet (named, with the card that ports each, in `docs/decisions/dc73ad7a-fresh-session-kickoff.md`). The delivery waits only for the session's ready snapshot, and no sleep stands in for the rest.
- That the plan file is read BEFORE the gate has no test: nothing observable separates the two orders from outside the service. The order is held by `ResumeService::start` preparing first, and by the record's Do not.
- The plan-read-before-gate ordering, as above, is the one named gap of the final round; both cargo runs are collected on both OSes.
