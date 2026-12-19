# 4e4df2a2 — the SessionStart consumer: lag cap, start buffer, ordered effects

Card 4e4df2a2 (P8-5 3d) is split. This record covers its first slice, the one every session scenario waits on: `SessionStart` persists the engine
session id, stamps `reached_ready_at` and marks the session ready. The rest of the card is carried by sibling cards:

- 7c7a46e5 (3d-2): tool attribution, subagent drift, the InstructionsLoaded audit, `note_mcp_request` on the injected clock, and the reconcile of a
  session flagged unhealthy (it must first locate and cite the TS site).
- 68f03ab0 (3d-3): `modalHold` / `drainBlock` in `GET /api/sessions`, the fleet `session:upsert` and the queue route (never in the MCP projections),
  and the session-changed refresh of both the fresh and the predecessor session on recycle, fork and resume.
- 07e6caaa (3d-4): the prompt-mismatch verdict, its redacted logging and the census test.
- d9b9f570 (the pty host): the permission-mode climb, the fallback-ready and boot-dialog timers, the kickoff after ready, the `sessionId` control
  frame, the boot-time `HoldChange` reachability check, and where `reached_ready_at` is stamped (below).

## Design

1. **The hook bound is a lag cap, not the gateway quota.** The gateway releases a session's share at hand-off, and coupling it to the actor would turn
   a stalled actor into dropped never-drop hooks upstream. `SessionHandle::deliver_hook` judges `submitted - applied` under the lock that numbers the
   hook: past `HOOK_LAG_SOFT_CAP` a droppable hook is refused; a hook that must not be dropped is always queued, and past `HOOK_LAG_HARD_CAP` the
   delivery says the session is wedged (`lagging`), which the consumer flags as unhealthy. Never-drop kinds stay unbounded past the hard cap by design
   (the reference never drops them either); `unhealthy` is the only escape valve. `HookKind` stays payload-free (a size pin), so the lag counts
   entries, not bytes: the engine id rides the consumer's task, not the queue.
2. **A hook of a start in progress is kept, not lost.** `Slot::Starting` holds a bounded buffer. `launch` replays it into the new handle under the same
   write lock as the slot swap, so a hook delivered meanwhile queues behind the replayed ones. A full buffer refuses a droppable hook, lets a hook that
   must be kept take the place of the oldest droppable one, and keeps one beyond the bound when only such hooks are held (`overflowed`). A failed start
   drops the buffer; a waiting consumer sees its receiver fail.
3. **The classification is one list, pinned equal.** `HookKind::never_dropped` (session layer) and `HookEvent::never_dropped` (gateway queue) say the
   same for every hook; a test in the daemon crate pins them equal. `SessionStart` is never dropped in both.
4. **The effects follow the barrier, in arrival order.** `SessionStart`'s effects run after `hooks_applied_through` on the ticket the delivery returned
   (incarnation-bound for the wait). `TimedOut` and `Gone` proceed on nothing (decision fcd0fa07): `TimedOut` is logged and the effects wait again
   until the hook is applied or the session is gone (fcd0fa07 allows skip or defer; skipping would lose the session's readiness for good), `Gone` is
   silent. The writes after the barrier are not themselves bound to the incarnation: the engine-id capture is skipped when the run has ended by then
   (`snapshot().alive`), which narrows the window but does not close it (card c3ca778a binds the queued hook to the run that admitted it). Two
   `SessionStart`s of one session take their turn in the order the hooks arrived (`Lanes`: a turn is taken on the drain task, begun on the effect task).
5. **Notify only after commit.** The engine id (with its rotation event, one transaction), and then the first-ready stamp, are each committed before
   `session_changed` (and the inbox signal when the write moved a column the inbox joins). The two writes announce through one helper that the exit
   recorder also uses.
6. **The gateway queue's count limits do not apply to a never-drop hook; its byte budgets do, softly.** The share is released at hand-off, so it was
   never the bound, and refusing there lost a `SessionStart` for good. Past a byte budget a never-drop hook is shrunk to what the consumer reads: its
   name (one of the never-drop names), a watched `PreToolUse`'s QUALIFIED `mcp__<server>__<tool>` name, stored as the watched table's own string and
   only when the hook's name equals it (the reference keys tool attribution on the qualified name; a bare or foreign-server name keeps none), the
   attribution fields `agent_id`, `agent_type` and `tool_use_id` when each is a plain token of at most 64 bytes, and a `SessionStart`'s `session_id`
   only when `is_engine_session_id` accepts it. A shrunk hook's JSON is at most `MAX_SHRUNK_BYTES` (512; the worst case is about 420) and the session
   is flagged unhealthy; it is never refused, and it is admitted even when it does not fit. Every hook is charged at least `ENTRY_FLOOR` (1024) bytes,
   a figure from size arithmetic (the entry, its session id, a one-field map node), not a measurement, so the byte budgets also bound how many
   entries the queue holds. So the bound is real but soft, in CHARGED bytes: queued bytes stay within the budget plus `ENTRY_FLOOR` per shrunk hook, and
   the NUMBER of shrunk never-drop hooks is not capped under a stalled drain, by design: the session lag cap runs after the drain (`HookSeq::submit`
   never refuses a never-drop hook), so it bounds nothing here. `unhealthy` (and the reconcile of 7c7a46e5) is the escape. A budget may be exceeded
   by at most one shrunk hook per admission. The consumer takes the `SessionStart` engine id off the hook once, validated (`engine_id_of`), so no raw
   id waits in an effect task. A slice that reads a new hook field must widen `shrink()` in lockstep (7c7a46e5, 07e6caaa, d9b9f570). When 7c7a46e5
   records attribution, a dropped-but-present `agent_id` must read as ambiguous/unknown, never as the main agent: the reference's consume returns
   confirmed-main on the ABSENCE of `agentId` (tool-attribution.ts:184-186).
   Two asymmetries with the reference, both reachable only by forged input. (a) The shrunk path deliberately differs from the reference's bare-name
   RECORD rule (pty/host.ts ~10229-10236 records any bare-watched name under the raw qualified name): a non-table name keeps no `tool_name`. That is
   safe because the PreToolUse matcher is the qualified table list (reference claude-settings.ts:11 and :259; Rust attribution.rs:7-9, used at
   prepare.rs:219), so the engine never emits such a hook; only a forged POST with the session's hook token could. The reference DOES register
   `memory_write` on loom-orchestration for companion sessions (orchestration.ts:2002-2006) and would record and consume such an entry; Rust keeps
   the name only for the table's own strings. (b) `HookEvent.never_dropped` is fixed at `new()` from the RAW hook, while the session layer's
   `kind_of` classifies the SHRUNK body, so a shrunk `PreToolUse` with a non-table name becomes `watched:false`: the gateway held it as
   never-dropped, but it is droppable at the session lag cap and the start buffer. The test pinning the two classifications covers raw hooks only.
7. **The engine id is validated where it is captured** (`is_engine_session_id`: exactly `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, the same set the TS port
   adopts in card 165c2ee4; a parity test pins it), because it is later placed after `--resume`. Not a UUID check: the judge's fake engine echoes a
   planted `--resume` id, and the scenarios plant non-UUID ids. A refused id is logged by length and hash only, nothing is written, no rotation event is
   filed, and the session still becomes ready. This is a deliberate hardening ahead of TS, which keeps the id unvalidated (TS parity is card 165c2ee4).

## TS decision verdicts

| Record / guard | Verdict |
| --- | --- |
| 932f13d4 rotation is a durable event only, no live nudge | KEEP: one `engine_session_rotated` row, no push |
| 08c81809 `reached_ready_at` is a first-only durable latch | KEEP: the store keeps the first stamp; see the divergence below |
| a50b8afd settings file removal needs a `SessionStart` | KEEP (already in `SessionRuns`; the order here is unchanged) |
| 7c1fc117 a second `SessionStart` with another id is a rotation | KEEP |
| fcd0fa07 never proceed on `TimedOut` / `Gone` | KEEP |
| b1da256d boot-dialog resolve fires on the first hook of any kind | not in this slice: d9b9f570 |
| c469d54e, 850eb55c, 096231e8, 25813ecc, 0050a17e, d2bd6255 (mode climb, ready timers, kickoff) | not in this slice: d9b9f570 decides each |

## Deliberate deviations

- `reached_ready_at` is stamped when the `SessionStart` is applied, TS stamps it at `markReady` after the mode climb. Until d9b9f570 ports the climb there
  is none to wait for; d9b9f570 re-sites the stamp.
- The previous engine id of a rotation is the one the row holds, read in the same transaction; TS compares against the live pty's id, which a spawn seeds
  from the resume id and the db write keeps in step. They differ only if the row was cleared while the process lived.
- A failed engine-id write is logged, flags the session unhealthy, and the session is still made ready (TS would throw out of the hook switch and
  leave readiness to the fallback timer, which d9b9f570 ports). A session ready without an id is not resumable, and the reconcile of 7c7a46e5 is its
  repair.
- `unhealthy` is flagged at the moment the buffer overflows or a delivery says the session is wedged, not after launch; it only logs (once a window)
  until 7c7a46e5.

## Do not

- Do not put a payload in `HookKind`: the lag cap counts entries and the size pin is what keeps that true.
- Do not refuse, discard or skip a hook that must not be dropped to keep a bound: shrink it or flag the session unhealthy instead.
- Do not keep the body of a never-drop hook past the gateway's byte budget, and do not apply the count limits to one.
- Do not persist, log or place after `--resume` an engine session id that `is_engine_session_id` refuses, and do not loosen it alone: it is the same set as the TS rule of card 165c2ee4 (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, a leading `_` refused), pinned by a parity test. It layers a first-character check over `is_file_token`, which stays as it was for `engine_transcript_path`.
- Do not read `registry.get(id)` again to wait on a bare sequence number: wait on the ticket the delivery returned.
- Do not announce a session write before its commit, or from a task that did not wait for it.
- Do not release a start's buffered hooks outside the lock that makes its slot live.

## Named gaps

- A session flagged unhealthy is not yet reconciled from its transcript (7c7a46e5).
- The consumer's `TimedOut` path is tested through a seam that forces the first waits to time out; the loom crate cannot stall an actor. The barrier
  itself is tested in loom-session.
- The capture's run-ended check and the write are not atomic (see design 4).
- The TS `[hook]` log line and the engine-id control frame are not ported (pty host).
