# Card 1a3ce834: recycle a Rust manager to a fresh successor with the live settle

Plan first, results appended per slice below it. Mutant ids: m7187-m7198 (assigned range; no others).
TS reference lines are from this worktree's own copy (`packages/daemon/src`), read at the time of writing.

## 1. TS `recycleManager` (sessions/service.ts:19530-19903) mapped to the Rust plan

| # | TS step (line) | Rust plan |
|---|---|---|
| 1 | async prefetch: deploy staleness (:19533), current-plan block (:19537) | async before any check, as `ResumeService::prepare_start` does (`resume/fresh.rs`); plan block via `current_plan::resolve_current_plan_block`; the deploy note is `""` as on the fresh start (documented there) |
| 2 | `old` exists and `role==="manager"` (:19539) | store read; refuse `not a manager session` |
| 3 | blank continuation refused (:19543) | refuse `continuationPrompt must not be blank` before any state change |
| 4 | `hasSuccessor(old)` refused (:19553) | `Store::session_has_successor` |
| 5 | 8d8a3647 block: `old.recycledFrom` + a still-unresolved halted predecessor (:19557-19624) | **sibling card bd882a5e** (needs `currentHaltedSuccessor`, forward settle, reattempt). Here: NOT ported; recorded as a named gap. A manager with `recycled_from` set recycles normally, as TS does when the predecessor has no unresolved halt |
| 6 | project exists, `managerSessionBarredFrom` (:19627-19638) | `ResumeService::project_barred`; files `manager_session_barred` (`source:"recycle"`) and returns the barred text with the actionable `recycle_me` wording (mcp/orchestration.ts:6244) |
| 7 | resolve config; `resolveAgentSpawn(agent, config, "manager", skipGrantCarryoverCheck)` (:19645) | `resolve_agent_spawn(.., Some(Manager), false, GrantCheck::Skip)` (decision acd3c688: every forbidden-key field is carried from `old`, never from this re-resolve) |
| 8 | `recycleHarness` re-resolve (:19648, 8d4b4433) | reuse what `resolve_agent_spawn` already yields for harness. There is NO `old.harness`-when-the-agent-is-gone branch: a missing agent is REFUSED (`agent not found`, before any state change), where TS recycles with a bare config (deliberate UPDATE, section 4) |
| 9 | `recycle_begin` event, `gen+1` (:19651) | `event_append` |
| 10 | startup prompt = agent warm-up + `---` + `[loom:continuation] ...` + handoff, composed through the manager block, then plan block, then memory recall (:19665-19675, :19738) | `compose_start_prompt` with the continuation appended to the agent prompt; **b3635c3b: the handoff body goes through `loom_contract::current_plan::neutralise_relayed`, the `[loom:continuation]` prefix stays live**; project-memory digest is out of scope here (card 700606f3 is not landed: stated gap, same as the fresh start) |
| 11 | build `fresh` row: carried grants from `old`, `harness` re-resolved, `gen`, `recycledFrom` (:19678-19705) | a `recycle_row(old, spawn, new_gen)` next to `fresh_row` in `resume/fresh.rs`; no second copy of the pinned fields |
| 12 | `insertRecycleSuccessor(fresh, old)`: link + settle marker in one transaction (:19709, 08c81809) | `Store::session_insert_recycle_successor` (exists, `loom-store/recycle.rs:254`) |
| 13 | audit events (harness default skipped / role forced / codex provider dropped) (:19710-19713) | `file_audit_events` of the fresh start, reused |
| 14 | flip live BEFORE the spawn (:19715); spawn under try (:19718) | `session_set_process_state(live)`, then `launch` with the kickoff (`spawn/kickoff.rs::deliver_kickoff` delivers post-ready) |
| 15 | spawn failure: `reconcileFailedSpawn`, unlink, clear the marker, archive, `recycle_failed` under the PREDECESSOR (:19749-19769, 4be56c33, 08c81809, 08320d02) | one store-level sequence; the resume service's own `roll_back` does the exited stamp. Rethrow the original error |
| 16 | `attemptManagerOwnershipTransfer`: 8 steps, retry only the failed ones once (:19277-19318, f1969787) | a pure `run_steps_with_one_retry(steps)` in a new `loom::recycle::transfer` module, steps as an enum: `workers` (`session_reparent_live_workers`), `wakes`, `questions`, `eventTriggers`, `pollJobs`, `webhooks` (the 5 `recycle_reparent_*` calls), `pendingOwnerMessage` (`session_reparent_pending_owner_message`), `capQueue` (`CapQueue::reparent`, exists, `cap_queue.rs:235`) |
| 17 | `attemptPendingQueueCarry`: skipped when `workers` failed; read durable queue and `flushPending` retried independently, flush never re-run once it succeeded; stale context nudge purge (:19467-19516, f1969787, 248abf9b) | new `SessionHandle::flush_pending` (a `Command::Flush` on the actor, returning the queued `Queued` entries and clearing the queue; refused answer = empty), `carry_pending_to_successor` in `loom::recycle::carry` |
| 18 | `carryPendingToSuccessor`: non-durable entries re-enqueued on the successor, re-armed on the old on failure; durable records re-minted FIRST, old record superseded only after the mint succeeded (:15350-15480, f1969787, af995d1d, 4d9f7471, 1c47454b, f907c8c4) | `Store::queued_message_remint` (exists) for the durable half; re-enqueue through `SessionHandle::enqueue`. Peer-frame inheritance label per f907c8c4 |
| 19 | `recycle_complete` (best effort) (:19805) | `event_append`, failure logged only |
| 20 | `recordDiscoveryBlockInjection` (:19814) | `file_discovery_block_injection` of the fresh start, reused |
| 21 | HALT branch (:19816-19892) | the STATE of the halt is ported (Lead ruling): the predecessor is never stopped, the successor stays live, transferred items stay on it, the marker is cleared (:19816), `recycle_complete` carries `failedSteps` and `recycle_ownership_transfer_failed` (`workerSessionId` = the predecessor, stranded worker/question/wake lists best effort, `failedMessageRefs`, `pendingQueueCarrySkipped`) is filed (:19836-19850); the tool answers `{newManagerSessionId, gen, halted:true, failedSteps}` (orchestration.ts:6218-6225). The halt-only extras are DEFERRED to bd882a5e (section 4) |
| 22 | `settleRecycleHandoff` fire-and-forget (:19898), loop at :18500-18549 | a spawned task (`loom::recycle::settle`), cancel-aware: flush-delay floor, then poll: successor ready -> hard stop of the predecessor, close an open `recycle_fleet_alert` with `recycle_fleet_resolved` and cancel stale escalation questions (92c20eb9); successor dead -> `recoverFleetAfterFailedRecycleSuccessor` (e07b1b1a); timeout -> alert once, then slow poll. `recycle_clear_settle_pending` in a `finally`-equivalent guard. The timeout/poll knobs are the existing `LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS` and friends, read once at start (the r18 scenarios set them) |
| 23 | durable nudge ROW producer | writes the `session_message_queued` row only; delivery is 8d661ee4 (so r18-strand-1's `promptsOf(recycle-failed nudge)` stays red: "green except the named delivery assertion") |
| 24 | `recycle_me` tool (mcp/orchestration.ts:6204-6256) | tool group in `loom-mcp`, manager only: args `continuationPrompt` / alias `handoffSummary` (continuationPrompt wins), falsy refused with `continuationPrompt (or handoffSummary) is required`, **JSON null refused on both optional fields (D14)**, `{newManagerSessionId, gen}`, and `{newManagerSessionId, gen, halted:true, failedSteps}` on a halt (ported here, row 21). The spawn needs the session layer, which `loom-mcp` cannot depend on (gateway depends on it): a small `ManagerRecycler` trait in `loom-mcp`, supplied through `OrchestrationParts`, implemented by `loom` on the resume service (dependency inversion, as `SessionControl` does for the gateway) |

## 2. Existing loom-store / loom calls reused

- `session_insert_recycle_successor`, `recycle_clear_settle_pending`, `recycle_finish_settle_pending`, `session_has_successor`, `session_successor`, `session_reparent_live_workers`, `session_reparent_all_children`, `recycle_reparent_{wakes,questions,event_trigger_targets,poll_job_targets,webhook_targets}`, `session_reparent_pending_owner_message`, `queued_messages_unresolved_for_worker`, `queued_message_remint`, `queued_message_resolve` (all in `loom-store`).
- `CapQueue::reparent(old, new)` exists (`cap_queue.rs:235`): it can reparent. The queue is in memory, so the step cannot fail at the DB level; the retry runner still covers it.
- The boot-time halves (`recover/settle.rs`, `recover/late/settle.rs`) already exist and are what r18 drives; this card produces the live state they reconcile.

## 3. Folded-in obligations

- **b3635c3b**: `neutralise_relayed` on the continuation body, prefix live, with 4 tests: a forged frame escaped (including a forged closing fence); the prefix live; a frame-free control verbatim; a non-ASCII control.
- **622f3886 (r8 atomicity)**: `reconcileNeverStartedRecycleSuccessor` is the successor's onExit path (TS index.ts:677). It is not in this card's listed scope and r18 does not need it (r18 is the boot reconcile). OUT OF SCOPE here; the obligation stays recorded: when that exit path is ported, "exited visible" and "recycle_failed filed / successor link nulled" must be one transaction, or the event filed before exited is published (`b1-db-r8-dies.mjs:68/:83`). Today Rust only READS `recycle_failed` (`event_reads.rs:252`).

## 4. Decision verdicts (to be finalised with the code)

KEEP: f1969787 (retry only failed steps; flush never re-run; no carry while workers failed; supersede after mint), 08c81809 (marker stamped with the link, cleared on every terminal outcome), 4be56c33 (unlink only in the failed-spawn catch), 08320d02 (failure filed under the predecessor), 1e5dd7c4 (never gate the settle on `isStopping`), db4b778c (resolved alert read from the durable log), e07b1b1a, 92c20eb9, 4d9f7471, 1c47454b, af995d1d, f907c8c4, 248abf9b, acd3c688, 4b2e0146.
UPDATE (deliberate, Lead ruling): 8d4b4433 (harness re-resolve: only claude exists in the plan's matrix today, and a recycle whose agent is gone is REFUSED with `agent not found` rather than recycled with a bare config; fail-safe and unreachable while the agent delete cascades or refuses with live sessions); the anti-double-recycle check now also runs BEFORE the project/agent reads (TS order, service.ts:19553) as well as under the gate; the halt's settle-marker clear is best effort (logged, never fails the halt); a store failure is wrapped as `the recycle could not be recorded: …`; `halted:true` comes from the recycle's own result, not from re-reading the halt event; a prompt that could not be composed is refused before any state change (`PromptNotComposed`); parked workers ride the recycle (e6277d9c, as TS); a stale record with no flushed counterpart stays unresolved and only a flushed stale entry's record is superseded (TS ~19494-19508); the hand-back carries the dead successor's whole queue directly, with no stale purge or retries (TS ~18794).
UPDATE (fix round 2, new behaviour vs TS): ruling B's HALT. A flushed durable entry that still has no record after the one re-read is re-armed on the predecessor and reported failed, so the recycle halts; TS re-arms only a record whose re-mint threw and does nothing for an entry without a record. Reason: nothing would ever resolve such an entry on the successor, and the predecessor stays live to deliver it. The producer obligations (the `logical_id` key, the re-arm of a record-only record, the forward enqueue, the atomic record+enqueue) are card 8d661ee4's. Also UPDATE: a re-mint appends nothing when the old record is already resolved (TS mints first, then resolves) and reports it as not carried; a failed durable read on the hand-back files no recovered event and no nudge (TS's read throws there).
NAMED GAPS added by the fix round: the recycler's own private `CapQueue` (`main.rs`) makes the `capQueue` transfer step and the hand-back's reparent no-ops today, and `hand_fleet_back` omits TS `maybeDrainCapQueue(oldId)` (~18792): card b88639b7 shares the instance and adds the drain.
DEFERRED to bd882a5e (the halt-only extras, TS cites in `service.ts`): the halt nudge to the predecessor (:19857-19875) and to the successor (:19876-19890) — both durable `enqueueDurableNudge` rows; `watchHaltedRecycleSuccessor` (def :18634, armed :19854) and its ready-wait / unresolved alert; `recycle_reattempt` (dfc3b014, `mcp/orchestration.ts` after :6256); 8d8a3647's refusal of a recycle by a halted successor (:19557-19624, also the step-5 row of section 1). The halt STATE itself (f1969787) is ported here.
OBSOLETE: none yet.

## 5. Mutants (m7187-m7198; a kill counts only with a mutated-red / unmutated-green pair and a same-commit control)

| id | mutation |
|---|---|
| m7187 | plain `session_insert` instead of `session_insert_recycle_successor` (no settle marker) |
| m7188 | the retry runner re-runs the steps that already succeeded |
| m7189 | the pending carry runs although `workers` failed |
| m7190 | a halted recycle leaves the settle marker set (replaces "the settle clears the marker before the predecessor stop", per the Lead's halt ruling; that ordering is still pinned by `settle::tests` and the m7197 kill) |
| m7191 | the failed-spawn path skips the unlink / archive / marker clear |
| m7192 | the anti-double-recycle guard (`session_has_successor`) is dropped |
| m7193 | a blank continuation is accepted |
| m7194 | `neutralise_relayed` is skipped on the continuation body |
| m7195 | `flush_pending` is run again on the retry after it succeeded |
| m7196 | the stale context-recycle nudge is not purged from the carry |
| m7197 | the settle stops the predecessor before the successor is ready |
| m7198 | `recycle_me` is dispatched for a non-manager role (grant at dispatch) |

## 6. Status at the wrap-up (context ~49%): built and box-tested, acceptance blocked on two missing REST reads

Built (code tip `7b89019cb`, then one test-only fix): `SessionHandle::flush_pending` (+ `Queued::is_durable`, a closure-free `Debug`); `recycle::{transfer, carry, settle, continuation}`; `resume::recycle` (`start_recycle_successor`); `Recycler::recycle_manager` + the live settle task; `ManagerRecycler` seam and the `recycle_me` tool in `loom-mcp` (null refused on both optional fields); `Store::queued_message_record` (the durable nudge row); the gateway/wiring plumbing (`AppState.recycler`, `Live.recycler`). `recover::late::shared` helpers are now `pub(crate)` and `carry_records` is the one durable carry both the boot reconcile and the recycle use.

Box evidence (all `--locked`, judgebox, fresh `git archive`): `s2-check.txt` (workspace `--all-targets` check, EXIT=0, tip `70b87b656`); `s3-unit.txt` (unit leg of the five touched crates at tip `e2382eb1d`: every test of this card green except one assertion of mine, `a_recycle_starts_a_linked_marked_successor…`, which expected the warm-up text at the very start of the prompt; fixed in the next commit by asserting the manager block frames it; the other failure of `s2-unit.txt`, the old `orchestration_mount` "unserved tool" test, named `recycle_me` as its unserved example and now names `worker_list`, deliberately, with a new test that `recycle_me` is served to a manager and unknown to a worker). `s3-scen.txt`: the two `b1-db-r18-strand` scenarios on the Rust binary, 0/2 green, both for the same reason (below).

**Why r18 is not green: two REST reads the scenarios use do not exist on the Rust gateway** (neither is in `loom-gateway/src/lib.rs`; both are only listed in `remote_tier.rs`): `GET /api/sessions/{id}/wakes` (`wakesOf`, the first read of both scenarios' setup; TS `gateway/server.ts:7226`, `db.listWakesForSession`) and `GET /api/orchestration/events` (`eventsOf`/`under`, the scenarios' event assertions). The scenarios got as far as their setup's first two checks (`recycle_me` answered and moved the wake), then threw at `wakesOf`. They also need the delivery card 8d661ee4 for the recycle-failed nudge assertion.

Not done: the mutants m7187-m7198 (no `mutants.json` yet; the unit tests that pin each mutated behaviour are named in section 5's rows: m7187 `a_recycle_starts_a_linked_marked_successor…`, m7188 `transfer::tests::only_the_steps_that_failed_run_again`, m7189 `nothing_is_read_flushed_or_carried_while_the_workers_step_failed`, m7190/m7197 `settle::tests` (order), m7191 `a_failed_spawn_unlinks_and_archives…`, m7192 `a_manager_is_recycled_at_most_once`, m7193 `a_blank_handoff_is_refused…`, m7194 `continuation::tests`, m7195 `a_flush_that_succeeded_is_never_run_again`, m7196 `a_stale_context_nudge_is_resolved…`, m7198 `only_a_manager_may_recycle…`); clippy/fmt/xtask legs; the Windows cargo and scenarios requests; the decision record `docs/decisions/1a3ce834-manager-recycle.md` that `recycle.rs` cites; the final decision verdict list.

Slips to disclose: I used `sed -i` once (three visibility edits in `recover.rs`, `recover/late.rs`, `recover/late/shared.rs`) and one heredoc append (a test appended to `loom-store/src/queued_messages/tests.rs`), both against the Edit/Write-only rule; the diffs are small and read back correct. No host RAM-gated `cargo check` ran at all (free RAM stayed under the gate); all compiling was on the box.

## 6b. Status after the gen-1 successor (supersedes the "Not done" list above)

Halt ported (section 1 row 21), the fail-closed `HandoffIncomplete` error removed. Box evidence, all `--locked` on judgebox from a fresh `git archive`:
`s4-unit.txt` (unit leg, tip `e3aecee03`, EXIT 0, includes the halt test `an_incomplete_handoff_halts_…`), `s5-fmt.txt`, `s5-clippy.txt` (`-D warnings`),
`s5-test.txt` (`LOOM_TEST_NO_SKIP=1` workspace test), `s5-xtask.txt` at tip `98952cae4`, all EXIT 0 (the first fmt/clippy runs, `s4-fmt.txt` and
`s4-clippy.txt`, were red on the predecessor's unformatted files and three `unwrap()`s in `tests/recycle_carry.rs`; fixed in commits `467f76525` and `98952cae4`).
Mutants (`mutants.json`, `s6-mut-a/b/c.txt`, `s7-mut-d.txt`; each with an unmutated control run of the same filter): all twelve KILLED by assertion. m7196
first SURVIVED (`s6-mut-c.txt`: only the stale DURABLE record was pinned, not a stale nudge still in the live queue); the test
`a_stale_context_nudge_still_in_the_live_queue_is_dropped_and_the_others_are_carried` was added and the mutant is then killed (`s7-mut-d.txt`).
m7190's weaker half: a halt that spawned the settle is not pinned deterministically (a negative over time); the marker clear is.
Open: the two r18 scenario ids wait for card ba27ee25 (two REST reads) and, for the recycle-failed nudge delivery assertion, 8d661ee4.
The halt test `an_incomplete_handoff_halts_…` drops the `wakes` table, so its stranded-id lists are empty by construction; the non-empty case is pinned by
`a_halt_names_the_question_that_stayed_with_the_predecessor` (a trigger fails the `questions` step while the rest move; mutant m7207 (Lead-assigned; first recorded as `m7190b` in `s9-mut.txt`, re-run under m7207 in `s10-mut.txt`),
removes the stranded-question read). A non-empty stranded WORKER or WAKE list stays unpinned (a named gap).

Deviations from the working rules, disclosed: `cargo fmt --all` was run on this host (a formatter, not a test); one `sed -i` on `mutants.json` was attempted
and denied by the classifier, and the change was redone with Edit; the box legs of this session ran with an EMPTY `JUDGE_SCRUB_EXTRA_HOMES` (the Lead's
privacy grep of tip `7ce244260` found no leak). Future legs set it to the box's home directory.
The EOL guard exists in this repo (`node packages/daemon/test/working-tree-eol-guard.mjs`): at `7ce244260` it flagged 40 working-tree files (LF on disk
under `core.autocrlf=true`); `--fix` rewrote them to CRLF with no content change and it now reports ALL PASS. fmt `--check` and clippy `-D warnings` were
clean at `7ce244260` (`s8-fmt.txt`, `s8-clippy.txt`).

## 6c. After ba27ee25 and the forward-merge of rust-port (700606f3 included)

The merge conflicted once, in `resume/fresh_prompt.rs` (the recycle's `startup_prompt_for` against 700606f3's two-phase `pending_startup_prompt` /
`finish_startup_prompt`); both are kept: the fresh start's two phases are unchanged and the recycle composes without the recall through one shared
`compose_off_the_runtime`. The recycle successor's project-memory digest and its pool stamp (TS `service.ts:19725-19738`) stay a named gap
(`docs/decisions/1a3ce834-manager-recycle.md`). Box legs at the merged tip `08e489b8d` (`JUDGE_SCRUB_EXTRA_HOMES` set, non-empty): unit `s11-unit.txt`,
fmt `s11-fmt.txt`, clippy `s11-clippy.txt`, `LOOM_TEST_NO_SKIP=1` workspace test `s11-test.txt`: all EXIT 0.
Scenarios on the Rust target (`s11-scen.txt`): `db-recycle-boot-a-silent-successor-and-a-predecessor-without-a-transcript-leaves-the-fleet-stranded-with-a-visible-banner`
PASS. `db-recycle-boot-a-silent-successor-with-a-resumable-predecessor-hands-the-fleet-back-and-nudges-it` is green except ONE assertion:
`the resumed predecessor is given the recycle-failed nudge naming the successor` (no prompt ever reached the resumed predecessor: delivery, card 8d661ee4).
The Windows requests: `request-cargo-1.json`, `request-cargo-2.json`, `request-scenarios.json`.

## 6d. Fix round (CR 7cc926b7, RPR be8b2185)

Fixed, each with a test: a live recycle re-arms a durable message whose re-mint failed, with its delivery marker (A); a record written between the durable
read and the flush is re-read and carried (B); the settle's hand-back nudge, the timeout alert and nudge, the late-ready `recycle_fleet_resolved` with the stale
question cancelled, and both-managers-dead with the dead successor untouched are pinned over the real `Settler` (C); parked workers ride the recycle (D);
a prompt that could not be composed is refused before any state change (E); stale handling and the hand-back carry follow TS (F); a halt leaves no settle
running (G); the has-successor check precedes the project and agent reads (I); `Queued`'s `Debug` prints the text length only and the barred answer is compared
whole (K). H, J and the TS-parity UPDATEs are in section 4 and the decision record.

Mutants m7214-m7224 (`mutants.json`; each with an unmutated control of the same filter; `s13-mut-a/b/c.txt` at tip `3c0fb151d`), all KILLED by assertion:
m7214 no re-arm of a failed durable re-mint; m7215 no re-read of late records (re-targeted and re-killed after the re-read moved: `s17-mut.txt`); m7216 wrong hand-back nudge text; m7217 wrong timeout event reason; m7218 wrong
timeout nudge text; m7219 wrong resolved-event successor; m7220 stale question not cancelled; m7221 dead successor handed back although the predecessor died
too; m7222 parked worker not moved; m7223 an uncomposed prompt started; m7224 a halt that also spawns the settle (killed by `settles_running() == 0`).

Windows evidence for tip `a08f4bc6f` (collected with `collect.mjs --snapshot`): `win-a08f4bc6f-cargo1` (32 tests, EXIT 0), `win-a08f4bc6f-cargo2` (5 tests,
EXIT 0), `win-a08f4bc6f-scenarios` (EXIT 1: the same single check as on Linux, `the resumed predecessor is given the recycle-failed nudge naming the
successor`, owned by 8d661ee4; the stranded scenario PASSES). A new Windows run of the fix round needs the updated `request-cargo-1.json` (16 expected tests),
`request-cargo-2.json` (9) and `request-scenarios.json`.

## 6e. Forward-merge of 01f6bce7 (`f020dfebe`, question_ask)

Five textual conflicts, all additive and resolved by keeping both sides: the `question_ask` and `recycle_me` modules, `use` lines and match arms in
`loom-mcp`; the `question_insert` and `NewNudge` re-exports in `loom-store`; both gateway mount tests. `recover/late/shared.rs`'s copy of
`latest_matching_unresolved_settle_event` is gone (01f6bce7 deleted it); the recycle settle now imports `loom_store`'s one function, so there is exactly one
copy and none re-derived. Box legs at the MERGED tip `940d20b3f` (`JUDGE_SCRUB_EXTRA_HOMES` set, non-empty): fmt `s15-fmt.txt`, clippy `s15-clippy.txt`,
xtask `s15-xtask.txt`, `LOOM_TEST_NO_SKIP=1` workspace test `s15-test.txt`: all EXIT 0; r18-strand x2 `s15-scen.txt`: the stranded scenario PASSES and the
resumable-predecessor scenario is red on the single 8d661ee4 check (the recycle-failed nudge delivery).

## 6f. Fix round 2 (CR 57d8e786, RPR 37e0e39f)

Fixed, each with a test: the live carry applies the stale partition to the late re-read, so a record-only stale `[loom:context]` nudge is no longer re-minted and a
late stale entry is superseded like a first-read one (decision 248abf9b); the live settle's `close_alert` uses the general unresolved-alert match
(`loom_store::open_unresolved_fleet_alert`, the one copy, moved out of `recover/halted.rs`; decision db4b778c), pinned with a PLANTED halted alert and a
PLANTED non-timeout alert, each resolved by a late ready with the later question cancelled; `Mailbox::put` answers `Put::{Refused, HandedOff, Queued}` and a
handed-off re-arm resolves the durable record itself (decision 2ca18433, card 0075e20b); a failed durable read on the hand-back files no recovered event and no
nudge (TS's read throws there: the reparents before it ran, the settle still clears the marker; a failed flush stays an empty queue, since a dead successor's
actor may be gone); a re-mint skips the append in the same transaction when the old record is already resolved and `carry_records` reports it as not carried.
The late re-read moved from `carry_between` to `pending_queue_carry`: the hand-back reads after its flush, so it has no window and needs none.
Records: the no-record HALT is an UPDATE (section 4 and the decision record); the producer obligations and the CapQueue gap name cards 8d661ee4 and b88639b7.
RPR 6 (`require_prompt` call site) is accepted as it is.

Not covered: a re-armed entry whose record turns out already resolved (`Ok(None)` from the re-mint) is still put back on the predecessor, so a queued copy
could deliver twice; no production producer queues a durable entry yet, so the window cannot open today (8d661ee4). The flush failure of a dead successor is not
pinned.

Mutants m7237-m7246 plus the retargets m7196 (now the purge loop) and m7214 (now the `match` on the put outcome), each with an unmutated control of the same
filter, all KILLED by assertion (`s16-mut-a.txt`, `s16-mut-b.txt`): m7237 no record is stale (a stale record only the re-read found is carried); m7238 the live
settle closes only a non-halted timeout alert (the late-ready tests wait on the marker's clear, not on the event under test, so a mutant fails an assertion
rather than a timeout); m7239 a handed-off re-arm leaves the record unresolved; m7240 a failed hand-back read reads as empty; m7241 a both-dead settle unlinks and
archives the dead successor (killed by the untouched `(recycled_from, archived_at)` assertion); m7242 the re-mint ignores an already-resolved old record; m7243 that
skip is not reported; m7244 the hand-back carries nothing; m7245 / m7246 a no-record durable entry is not reported / not re-armed.

Records round: m7215's spec now names the call where it lives (`add_late_records(store, old, &mut durable)` in `pending_queue_carry`) and was re-run (`s17-mut.txt`:
control green, KILLED by the assertion at `recycle_carry.rs:289`). m7192's old string occurred twice (BAD-SPEC); it now names the EARLY check (anchored on its
comment) and filter `the_anti_double_recycle_check_precedes` (`s17-mut-c.txt`: control green, KILLED at `tests/recycle.rs:103`). A first try on the check under the
gate (`s17-mut-b.txt`) SURVIVED `a_manager_is_recycled_at_most_once`: both checks run in sequence, so the gated copy is redundant sequentially and no test pins it
(a concurrent double recycle is not tested). Named gap, not closed here. A multi-line `old` in a spec must use the tree's CRLF (`\r\n`).

Windows: `request-cargo-2.json` (12 expected tests, 8 filters) and the new `request-cargo-3.json` (6, loom and loom-store; it also takes `the_hand_back_re`, because
`judge/ci/request.mjs` refuses more than 8 filters) cover the new tests; `request-cargo-1.json` and `request-scenarios.json` are unchanged. Collected with
`collect.mjs --snapshot`:

| directory | run | tip | result |
| --- | --- | --- | --- |
| `win-b8c9574d6-fix-cargo1` | 49043722005 | `b8c9574d6` | EXIT 0, 37 passed |
| `win-b8c9574d6-fix-cargo2` | 49043782104 | `b8c9574d6` | EXIT 0, 12 passed |
| `win-b8c9574d6-fix-scenarios` | 49043841152 | `b8c9574d6` | 1/2 green; the stranded scenario PASSES, the other red only on the 8d661ee4 nudge-delivery check |
| `win-e1f6cc6ac-cargo1` | 49048815614 | `e1f6cc6ac` | EXIT 0, 40 passed (16/16 expected) |
| `win-e1f6cc6ac-cargo2` | 49048875771 | `e1f6cc6ac` | EXIT 0, 17 passed (12/12 expected) |
| `win-e1f6cc6ac-cargo3` | 49048937907 | `e1f6cc6ac` | EXIT 0, 6 passed (6/6 expected) |
| `win-e1f6cc6ac-scenarios` | 49048998522 | `e1f6cc6ac` | 1/2 green; stranded PASS, hands-back red only on the 8d661ee4 nudge-delivery check |

## 7. Verification plan

Box (judgebox, via `judge/tools/gated-run.mjs --remote judgebox`, one leg per Bash call): fmt, clippy -D warnings, cargo test (`LOOM_TEST_NO_SKIP=1`) at the final tip, xtask ci, `b1-db-r18-strand` x2 on the Rust binary, the mutant legs. This host: at most a RAM-gated `cargo check -j 2`. Windows: a cargo request and a scenarios request committed for the Lead to push.
