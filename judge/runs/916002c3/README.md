# Card 916002c3: the loom-session actor, Phase and registry over a fake PtyBackend (P8-5 card 2)

Legs ran through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only on the box; the Windows runs are the Lead's (`request-cargo.json` for the original code, `request-cargo-r2.json` for the fix round). On this Windows host only a RAM-gated `cargo check` ran.

## What is in this card

- `loom-session`: `Queued`/`Entry` queue, `Phase` + `Holds`, the actor (`actor.rs`), `SessionHandle`, `SessionRegistry` (supervised actors, panic isolation, `is_reachable`, the MCP census store), `annotated_message_text` (one function for the write and for `written_len`), `drain_block` and `idle_eligible`.
- `loom-session::plan_drain_with`: `plan_drain` with `written_len` asked per entry at plan time through a closure, so it is never stored (card f41d6617) and an entry the run never reaches is never projected (a projection resolves a delivery tail, decision ea77f71d). `plan_drain` is `plan_drain_with` over the stored field, unchanged for card 1's tests.
- `loom-pty` feature `test-support`: `loom_pty::fake` (an in-memory `PtyBackend`, no threads).
- `loom-mcp`/`loom-gateway`: `SessionLiveness`, `AlwaysReachable`, `AppState.liveness`, asked by `guard::mcp_session` after the token. **The production wiring (`crates/loom/src/wiring.rs`) still wires `AlwaysReachable`** (D3 in `docs/cutover-notes.md`): a registry-backed answer would turn the slice comparison red; card `fcd0fa07` switches it.
- Split out, with the Lead's approval: held-FYI bundling, the ambiguous-dispatch archive and `giveUpLineages` are card `40838ae3`.

## Evidence

The table below is the ORIGINAL round (code `a9dd12744`; `0e8e082f5` added only two comment lines to `crates/loom/src/wiring.rs`, so those legs hold for it because the change is comment-only). Everything under "Fix round" is the second round, whose code tip is `458a69881`; the original-round logs say nothing about the fix-round code.

| Log | Tip | What it shows |
| --- | --- | --- |
| `lock-final.txt` | `1e0bdb1c6` | the box's cargo resolved `loom-session`'s new dependencies (`+6` lines in `Cargo.lock`); `Cargo.lock` carries exactly that diff, applied by hand from the log, not generated here |
| `fmt-red-1.txt` | `fd36a2aa1` | RED, history: the first `cargo fmt --check` found 14 hunks in 5 files, applied by hand from the log |
| `fmt-final.txt`, `clippy-final.txt`, `unit-final.txt` | `a9dd12744` | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -D warnings`, `cargo test -p loom-session -p loom-pty --locked`: all EXIT=0 |
| `test-final.txt` | `a9dd12744` | `LOOM_TEST_NO_SKIP=1 nice -n 10 cargo test --workspace --locked -j 4 --no-fail-fast`: 2576 passed, 0 failed, 0 ignored |
| `xtask-final.txt` | `a9dd12744` | `cargo --locked xtask ci`: ok |
| `features-final.txt` | `a9dd12744` | `cargo tree -e normal,build,features -p loom` has 0 lines naming `test-support` and 0 naming `loom-pty` (the `loom` binary does not depend on `loom-pty` yet); `loom-session`'s normal edge to `loom-pty` carries the default feature set only |
| `mutants-final.txt` | `613cadb43` | m5987-m6000: 12 KILLED, 2 SURVIVED (m5988, m5994), every control green |
| `mutants-survivors-rerun.txt` | `fa01b2f39` | m5988 and m5994 KILLED by the strengthened tests (`the_plan_and_the_write_use_the_generation_before_the_submit_increments_it` now counts the plan's length; the channel test pins the literal 256) |
| `reds-1-timeout.txt` | `fa01b2f39` | red1 and red2 (the liveness guard on `/mcp-setup` and `/mcp`) KILLED; red3 made the test HANG and the leg hit its 90-minute limit (RUN-TIMEOUT, EXIT=124): the snapshot waits had no bound |
| `reds-2.txt` | `bcf9e566d` | red3 KILLED once the waits were bounded (a missing state fails after 60 virtual seconds); red5-red15 KILLED; red4 BAD-SPEC (a multi-line `old` did not match the archive's line endings) |
| `reds-3.txt` | `1274428a3` | red4 rewritten as a one-line mutation, KILLED |

Mutant ids: m5987-m6000, 14 of 14 used. The `redN` ids in `reds.json` are known-bad versions of the code for tests the mutants do not reach (the liveness guard on both mounts, the reconcile tick, the stop queue clear, the exit record, the duplicate refusal, the census guard, the date, the hash, `trimStart`, the viewer's busy, the exhaustion exemption, the delivery marker, the Enter write and the modal-as-dialog mapping); they carry no `m` id because they are not decision-branch mutants.

## Decision verdicts

| Record | Verdict | Where |
| --- | --- | --- |
| 6439c51f the "system" sender carries no identity, applied inside enqueue | KEEP | `entry_of` builds every queued entry through `Entry::new`; `two_system_messages_never_share_a_turn` |
| ea77f71d the delivery tail resolves once, on first touch | KEEP | `Queued::text_with_delivery_tail`; a failing resolver resolves to nothing (TS `try/catch`) |
| 78e4b3f2 / 4af5aefa / 21a281b6 text annotation (possible-duplicate frame, paste-recovery age, mint stamp), one function for the write and the length | KEEP | `text.rs`, `annotated_message_text`; read to the end, including GATE 1 and GATE 2 and the `trimStart` the paste-recovery note ends with |
| f41d6617 the byte bound counts what is written, at plan time, with the pre-increment generation | KEEP | `plan_drain_with`; `the_byte_bound_is_measured_at_plan_time_not_at_enqueue`, `the_plan_and_the_write_use_the_generation_before_the_submit_increments_it` |
| b5ab3aa4 an arrival with a queue behind it goes through the drain, never submits alone | KEEP | `Actor::enqueue` |
| eac3464d / e01687ea same-sender coalescing, the reorder and the leapfrog cap | KEEP | `plan_insert`, applied by `Actor::enqueue` |
| 5f825506 the exhaustion predicate is shared by the enqueue gate and the drain's composer scan | KEEP | `exhaustion_hold_applies_to`, used by `plan_drain`, `idle_eligible`, `drain_block` |
| b70eade0 no enqueue-side composer fast path | KEEP | the composer reaches the engine through the drain's scan |
| 2521bf51 a human submit awaiting confirmation holds both delivery paths | KEEP | `Holds::human_submit_held_until_ms`, read by `hold_reason` for both |
| M1 (busy armed synchronously) | UPDATE | an error return, never a panic (D6) |
| M2 (`finalizingSessions`, no await between lowering busy and draining) | OBSOLETE | an actor runs a command to completion |
| `isHumanSubmitHeld` clears on expiry | UPDATE | cleared at the start of every drain and enqueue (D5) |
| `getDrainBlock` order (modal ahead of busy, retry-wait, context-exhausted) | KEEP | `phase::drain_block`, a table test; takes `&Phase` so it cannot clear anything |
| architecture sketch `Booting(BootStage)` carrying the boot dialog and mode cycle | UPDATE | they are holds on a session that is already `ready` (TS sets `ready` first), so they live in `Holds` |
| `isMcpReachable` live pty beside the token (`server.ts` 932-947) | KEEP | `SessionLiveness` + `SessionRegistry::is_reachable`; wiring carried (D3) |
| `registerTestMcpSession` test-mode door | OBSOLETE here | D9 |
| 98c4a651 inbound-MCP census | KEEP, storage only | D4 |
| TS `live.pending` has no cap | KEEP | D1 |
| architecture :140 bounded command channel (256), callers await room | KEEP | `COMMAND_QUEUE`; `the_command_channel_holds_exactly_its_bound_and_a_caller_waits_for_room` |
| architecture :147 panic isolation by a supervised task, `actor_panicked` recorded, tree killed | KEEP | `supervise`; `a_panic_in_one_actor_ends_that_session_and_nothing_else` |

## Fix round (RPR 8b652a23 rulings 1-8, CR 51906203 items 9-13)

Code tip `458a69881` (after the forward-merge of rust-port `32601da15`, `c4c4c2223`; the only conflict was `docs/cutover-notes.md`, both sections kept). Docs/judge-only commits may follow it; `git diff 458a69881 HEAD -- crates Cargo.lock` is empty.

| Log | What it shows |
| --- | --- |
| `unit-r2.txt` (tip `b68a6647a`, before the `m6107` test change) | `cargo test -p loom-session -p loom-pty --locked`, EXIT=0 |
| `fmt-r2.txt`, `clippy-r2.txt`, `xtask-r2.txt` | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -D warnings`, `cargo --locked xtask ci`: all EXIT=0 |
| `test-r2.txt` | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked -j 4 --no-fail-fast`: 2771 passed, 0 failed, 0 ignored |
| `features-r2.txt` | 0 lines name `test-support` and 0 name `loom-pty` in `cargo tree -p loom`. **Vacuous until `fcd0fa07` gives `loom` a `loom-session` edge** (an obligation of that card: re-run this leg then) |
| `mutants-r2.txt` (tip `b68a6647a`) | m6103-m6113 and the re-run m5987-m5995, m5997-m6000: every control green, all KILLED, each by an assertion (read from the panic lines) except m6107, see next row |
| `mutants-r2b.txt` (tip `458a69881`) | m6107 first died of an arithmetic overflow in the test (`wall - 1` on a clock that read 0), not an assertion; the test now takes its wall time from `SystemTime` and m6107 is KILLED by an assertion |
| `reds-r2.txt` | red3-red7, red11, red14, red15 re-run (their files changed; red4 and red7 re-specified): all KILLED. red1, red2, red8-red10, red12, red13 target unchanged files and were not re-run |
| `windows-r1/`, `windows-r1b/` | the Lead's Windows+Linux cargo runs of the ORIGINAL code (pre-fix-round, tree `7585f7827`, merge object `008df7389`). **r1's `testFilter` MISSED `tests::start_spawns_through_the_backend_on_a_blocking_thread`** (`tests::a_`/`tests::the_` do not match `start_`), so it never ran there; r1b re-ran it alone, GREEN on both OSes. collected with `--tree`, so completeness is unchecked. The fix-round code has no Windows run yet: `request-cargo-r2.json` is for the Lead |

New mutants (ids m6103-m6113, 11 of 11 used): m6103 on_deliver on the immediate hand-off; m6104 stop without the generation bump; m6105 a boot-stop made ready; m6106 lookback rounded up; m6107 system clock reads no wall time; m6108 ActorGone not mapped to SessionDead; m6109 start does not hold its id; m6110 tree killed before the session is published dead; m6111 every session shares one census token; m6112 enqueue on a stopping session dropped as dead; m6113 Exited phase invents code 0. **m5996 is retired**: its target (an explicit tree kill before the report) no longer exists, and the replacement `release` kill is equivalent to the tree's own drop-kill, so the mutant would survive for no reason; m6110 is the order mutant. `release(tree, kill)` stays anyway: the explicit `tree.kill(Hard)` runs the stop's verification (member count, wait for the exit) and returns a report, where the tree's own drop only calls `kill_tree`; the observable state is the same, the timing and the verification differ.

## Final round (RPR 3bdcfdc1 READY; Lead gen 537)

`windows-r2/` is the Lead's Windows+Linux cargo run of the fix-round code (tree `7ee23dfac`, run 47774195844, GREEN: 731 passed on Windows, 734 on Linux, collected `--tree`, byte-identical to the download).

Mutant **m6134** (id range m6134-m6137, one used): the spawn closure removes the id's reservation before it spawns, i.e. the id is freed while the spawn still runs. **Predicted before the run:** `a_failed_or_abandoned_start_gives_its_id_back` fails at the assertion "the spawn is still running, so its id is still held after its caller went away" (`registry.adopt` returns `Ok` where `Duplicate` is expected), and nowhere earlier. red7 is re-run against the stronger census assertion `registry.census_rows() == 2` in `inbound_mcp_requests_are_counted_per_router_for_live_sessions_only`; predicted: it dies at that assertion with 3 rows.

**Result, all at the clean committed tip `c32da987c`** (no code commit follows it; logs `fmt-r3`, `clippy-r3`, `xtask-r3`, `test-r3`, `mutants-r3`, `reds-r3`): fmt, clippy `-D warnings`, xtask EXIT=0; workspace test (`LOOM_TEST_NO_SKIP=1`) 2923 passed, 0 failed; m6134 control green, KILLED at `tests.rs:357`, the predicted post-abort `Duplicate` assertion; red7 control green, KILLED at `tests.rs:261` with `left: 3, right: 2`. Not re-run, since their target is unchanged: every other mutant of the earlier rounds. `request-cargo-r3.json` (16 expectTests, 8 filters, includes the two changed tests) is for the Lead's fresh Windows leg; the final code was then run on Windows by the Lead (`windows-r3/`, see the last section's bullets). `request-cargo-r2.json`: 16 expectTests, 7 testFilter entries, and every expectTest is matched by at least one filter (checked by a substring loop, each also confirmed `ok` on the box in `unit-r2.txt`).

Decision verdicts added: **2ca18433 `onDeliver` only on the drain tail: KEEP** (`D10`; the immediate hand-off never runs it, the b5ab3aa4 idle-drain path does). The stop generation bump (h:16354), `ready` kept by a stop (h:13249) and a stopping live queueing an enqueue (h:11749, h:11841): KEEP, TS parity. The reorder lookback `floor(COUNT)` (h:11924): KEEP as parity, D7 fixed. Wall-clock `Date.now()`: KEEP via `SystemClock`.

Disclosures: (1) commit `ad90272af` (14 `async fnan_` headers in `actor.rs`) cannot be traced from the repo to the scripted `node -e` rewrite of `message.rs`/`phase.rs`; the damage pattern (a missing space after `fn`) is the same class but I have no log of what produced it, so I do not claim either. (2) In this round I appended the new tests to `tests.rs` with a shell heredoc, against the round's rules; it left mixed line endings, which a local `rustfmt --config newline_style=Windows` over `loom-session`/`loom-pty` normalised (rustfmt also formatted my edits; the box fmt leg confirms). No `node -e`, no `sed -i`. (3) Local `cargo check -p loom-session -p loom-pty --all-targets -j 2` ran on this host (RAM-gated); no other cargo ran here. (4) The start-race test uses an explicit gate in a `GatedBackend`, not a `std::sync::Barrier`: with the reservation only one start ever reaches the backend, so a barrier of two would never release.

## What the checks do not cover

- The actor runs over an in-memory fake: no real pty, no real engine output, no real Stop hook. The Windows run exercises the fake's threadless paths and `ProcessTree::kill` through the fake only.
- TS `modalBlockedEngaging` engages the modal hold on ANY enqueue (h:11760); the actor only refuses a human one. Carried to the modal card.
- Windows ran the final code (`windows-r3/`, run 47888466028, snapshot of `bcf088c6e`, source tree `7cc723218`): Windows 732 passed, Linux 735 passed, EXIT=0, all 16 expectTests `ok` on both. Only the filtered packages ran there, not the whole workspace.
- The M1 error return has no test (nothing in the actor can break it).
- The fake's own tests (`fake::tests`) are not mutated separately; the session tests use every fake path they cover.
- The stop test uses `KillMode::Hard`; the graceful schedule waits real time and belongs to `loom-pty`'s own legs.
- Which call sites drain: Stop hook (`TurnCompleted`), enqueue idle-drain and the reconcile tick are the actor's. The draft-discard site, the modal-release and settle sites are later cards' (they need the composer and the screen scanner, `loom-engine`).
- The queue's `Entry.written_len` field stays 0 in the actor and is not read; a caller that fills it for `plan_drain` is card 1's table tests.
