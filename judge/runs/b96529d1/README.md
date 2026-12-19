# b96529d1: the actor's busy edges are persisted to `sessions.busy`

Evidence for `docs/decisions/b96529d1-session-busy-is-persisted-from-the-actor-edges.md`. Everything ran on judgebox (Linux, rustc 1.99.0) through `box.sh` and `legs.sh`; each log's header names the source sha of the uploaded archive. Free disk before every leg: 100-130 GB (the `df-*.txt` files and `mutants/df-*.txt`; the rule is at least 40). Windows round 1 ran green on the first tip (23f4525cf): all 11 tests ok, collected in `win-r1-loom-a`, `win-r1-loom-b`, `win-r1-session` (each `SUMMARY.txt`). The fix round's new tests have a validated request, `windows-request-loom-fix.json`, not yet run.

## Legs on the final tip (round r5, source f51524790, the merge of rust-port 8814c1c3d into the branch)

| Leg | Log | Result |
|---|---|---|
| fmt | `fmt-r5.txt` | clean, `EXIT=0` on line 7 |
| clippy | `clippy-r5.txt` | clean, `EXIT=0` on line 23, no `error`/`warning` line |
| loom-session, whole package | `test-loom-session-r5.txt` | 199 + 23 passed |
| loom, whole package | `test-loom-r5.txt` | 1286 passed, 0 failed (22 `test result: ok`), first `EXIT=0` on line 1651 |

Earlier rounds on the pre-merge tips, kept as they ran: `fmt-r2.txt`, `clippy-r2.txt`, `test-loom-session-r2.txt` (source 8f9a19275); `test-loom-r3.txt` (source a9bbb123d, 1277 passed, after the hang below); `fmt-r1.txt` is an infrastructure failure (my first run was killed mid-extract and left a partial tree; `xtask/Cargo.toml` missing), superseded by `fmt-r2.txt`. A first `loom` run at 8f9a19275 never produced a log: the host's memory guard killed the shell, and the box run (a hung test, see below) was killed by pid.

**A hang found by the box, fixed:** `a_busy_edge_that_cannot_be_written_never_stops_the_actor` called `Store::close`, which waits for every other clone of the store, and the registry's recorder holds one: the test binary stood at 0 % CPU for 93 minutes. The test now fills the writer's queue behind a held DB thread instead.

## Mutants (m8323 to m8332 and m8335; m8333, m8334, m8336, m8337 released)

Patches in `mutant-patches/`, logs in `mutants/`, run in `r-b96529d1-mutant-target` (round r4, source a9bbb123d, `legs.sh` touching the files it mutates and restores). Every log: no `error[E`, no `PATCH-FAILED`, first `EXIT=101` is the test run, ends `GIT-DIFF-LINES=0`; each recompiles its own crate (the `Compiling` lines) and the only warnings are its own (m8327 unreachable pattern, m8332 unused import).

| Id | Mutation | Killed at (`crates/loom/tests/session_recorder.rs` unless named) |
|---|---|---|
| m8323 | `record_busy` drops the rising edge | 7 tests, first `:559`, `:576`, `:597`, `:610`, `:656`, `:672`, `:693` |
| m8324 | drops the falling edge | `:563`, `:582`, `:598`, `:659` |
| m8325 | writes the inverted flag | six tests, `:559` to `:691` |
| m8326 | the actor reports an edge in every phase (`loom-session`) | `tests_busy_edge.rs:67`, the Booting Stop |
| m8327 | the committed edge is not announced | `:672` |
| m8328 | the rising write does not stamp `last_activity` | `:561` |
| m8329 | one spawned write per edge instead of a queued one | `:656`, the order test (it uses the unguarded `session_set_busy`, so `:645` and `:693` die too) |
| m8330 | a refused queue panics the actor | `:631`, with the mutant's own panic at `session_recorder.rs:144` |
| m8331 | the falling edge also clears the exhaustion mark | `:691` |
| m8332 | the rising edge does not clear the mark | `:693` |
| m8335 | the rising write has no exited-row guard | `:645`, the late edge after the exit row |

Not covered by a mutant: the exit-before-edge ordering through the real actor (the guard in m8335 and the queue order in m8329 are each killed by their own test, but no mutant breaks only the actor's call order), the announcement's content, and the HTTP routes and MCP projections (pinned at the row they read).

## Fix round (RPR NOT-READY, one round)

Legs run through the shared runner (`box2.sh` calls `box-cargo-leg.sh`: a fresh `tar -x -m` extraction per leg, the 40 GB disk floor, which prints `DISK-FREE-KB` at the top of every log; free disk 118 to 157 GB), logs under `fix/`.

What the round changed: (1) the resume clears the crash residue in `flip_fresh_live`'s transaction, BEFORE the start, and the post-start write is gone; (2) `SessionRecorder::record_busy` has no default (the first round's default let `RunEndRecorder`, the production wrapper, swallow every edge; found while writing the chain test), and `RunEndRecorder` forwards it; (3) the rising edge's two writes are one transaction; (4) tests for the refused announcement, the falling edge's stamp, a 'starting' row, a failing clear, the production recorder chain and the resume race.

| Leg | Log | Result |
|---|---|---|
| fmt | `fix/fmt-r6.txt` | RED, `EXIT-fmt=1`: one rustfmt diff in `start/tests.rs`, fixed in b01c89415 |
| fmt | `fix/fmt-r7.txt`, `fix/fmt-r9.txt` | clean, `EXIT-fmt=0` |
| clippy | `fix/clippy-r6.txt`, `-r7`, `-r9` | clean, `EXIT-clippy=0` |
| loom-store | `fix/test-loom-store-r7.txt` | 1221 passed, `EXIT-tests=0` |
| loom-session | `fix/test-loom-session-r7.txt` | 199 + 23 passed, `EXIT-tests=0` |
| loom | `fix/test-loom-r7.txt` (b01c89415) | 1289 passed, `EXIT-tests=0` |
| loom | `fix/test-loom-r9.txt` (8b017b84c, the final tip) | 1289 passed, 0 failed, `EXIT-tests=0` |

Mutants (patches in `mutant-patches/`, logs in `fix/mutants/`; each log has no `error[E`, no `PATCH-FAILED`, identical `TREE BEFORE` and `TREE AFTER`, no warning; every leg re-extracts, so each recompiles the workspace crates from its own source). Ids m8423 to m8426 are released.

| Id | Mutation | Killed at |
|---|---|---|
| m8395 | the announcement also fires for a refused edge | `session_recorder.rs:718`, `an_edge_the_writer_refuses_signals_nothing` |
| m8396 | the falling edge does not stamp `last_activity` | `session_recorder.rs:566` |
| m8397 | the rising guard is `process_state = 'live'` | `session_recorder.rs:730`, the starting row |
| m8419 | `RunEndRecorder` does not forward `record_busy` | `start/tests.rs:342` (the production chain) and the resume race test |
| m8420 | the rising edge's writes are not one transaction | `session_recorder.rs:743` |
| m8421 | `flip_fresh_live` does not clear busy | `resume/tests/busy_edge.rs`, the crash residue test |
| m8422 | the old post-start `busy = 0` write is back | the resume race test |

**m8422 survived twice before it died** (`EXIT-mutant=0` in the first two attempts): the test polled for the first `busy = 1`, which the edge writes BEFORE the late clear lands, and the unparked, live-resumability row gave `after_start` no earlier write, so its clear was queued ahead of the edge. The test now reads the column after the resume returned, and the row is `dead` so the bookkeeping's first write queues ahead of the edge. Those two logs were overwritten by the killing run; a third attempt on a stale round directory (the archive was not re-uploaded) showed the same hash and is not counted.

Not re-run at the final tip: the first round's m8323 to m8332 and m8335 (killed on a9bbb123d; m8329's patch no longer applies since `session_set_busy` is gone, and m8328, m8331, m8332 and m8335 touch code the transaction change reshaped). m8395 to m8397 and m8420 ran on b01c89415, whose only difference from the final tip is `busy_edge.rs`.

## Forward-merge round (rust-port e020e6244 merged, every leg at ca3588dae)

`git merge rust-port` merged without a conflict. Legs run through `judge/ci/box-cargo-leg.sh` (read from the tree) on the merged tip in one round directory, logs in `merged/`, each with `DISK-FREE-KB` at the top (164 to 178 GB), the round directory and both targets deleted afterwards (`ls` on the box finds nothing).

| Leg | Log | Result |
|---|---|---|
| fmt | `merged/fmt.txt` | clean, `EXIT-fmt=0` |
| clippy | `merged/clippy.txt` | clean, `EXIT-clippy=0` |
| loom-store | `merged/test-loom-store.txt` | 1225 passed, `EXIT-tests=0` |
| loom-session | `merged/test-loom-session.txt` | 204 + 23 passed, `EXIT-tests=0` |
| loom | `merged/test-loom.txt` | 1311 passed, `EXIT-tests=0` |

**Lines this branch removes against rust-port** (`git diff rust-port...HEAD -- crates`, every `-` line):
- `Store::call`'s doc line and signature: moved, not removed. `call` now sits after the new shared `job()` builder, with its doc and body unchanged except for using `job()`.
- `Store::session_set_busy` (2 lines): its only caller was the post-start write below; the busy write is `submit_busy_edge`, and the resume clear is in `flip_fresh_live`.
- the `session_set_busy` call and its `note("clearing busy", ..)` in `resume.rs::after_start` (3 lines): the card's fix (the clear moved before the start).
- the `ExitGate` construction line in `resume/tests.rs`: re-written with the new `edges` field.
- the `use loom_session::{..}` line in `tests/session_recorder.rs`: re-wrapped with the added `HookKind, Kind, Queued`.
- the `VALUES ('{id}', ... 'live', 1, ..)` line in the same file's seed helper: now takes the busy value as a parameter (`seed_with`).
No line of 39df0ffa's is among them. `git log --diff-filter=DR rust-port..HEAD -- judge/runs` prints nothing: no committed log was deleted or renamed.

**Mutants, all 18 re-run by name on the merged tip** (patches in `mutant-patches/`, logs in `merged/mutants/`; each: first `EXIT-mutant=101`, no `error[E`, no `PATCH-FAILED`, `TREE BEFORE` equal to `TREE AFTER`; the only warnings are the mutant's own: m8327's unreachable patterns and m8332's unused import). Four patches no longer applied to the transaction-shaped code and were re-derived under the SAME ids (m8328, m8331, m8332, m8335), and m8329 was re-derived because `session_set_busy` is gone (it now spawns a raw `UPDATE`). Nothing was retired.

| Id | Killed at (first panic) | Failing tests |
|---|---|---|
| m8323 | `start/tests.rs:342` | 11 |
| m8324 | `session_recorder.rs:601` | 4 |
| m8325 | `start/tests.rs:342` | 10 |
| m8326 | `loom-session tests_busy_edge.rs:67` | 1 |
| m8327 | `session_recorder.rs:675` | 2 |
| m8328 | `session_recorder.rs:561` | 1 |
| m8329 | `session_recorder.rs:648` | 6 |
| m8330 | `loom src/session_recorder.rs:144` (the mutant's own panic), failing `a_busy_edge_that_cannot_be_written...` | 1 |
| m8331 | `session_recorder.rs:694` | 1 |
| m8332 | `session_recorder.rs:743` | 2 |
| m8335 | `session_recorder.rs:648` | 2 |
| m8395 | `session_recorder.rs:718` | 1 |
| m8396 | `session_recorder.rs:566` | 1 |
| m8397 | `session_recorder.rs:730` | 1 |
| m8419 | `start/tests.rs:342` | 2 |
| m8420 | `session_recorder.rs:743` | 1 |
| m8421 | `resume/tests/busy_edge.rs:16` | 1 |
| m8422 | `resume/tests/busy_edge.rs:55` | 1 |

Windows on the merged tip, for the Lead to push (each validated, `validateRequest` returned `[]`): `windows-request-merged-loom-a.json` (6 tests), `windows-request-merged-loom-b.json` (9 tests) and `windows-request-merged-session.json` (2 tests); together the 11 first-round tests and the fix round's new ones. Not yet run.
