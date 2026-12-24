# 9f7f2b50 — `DURABLE_AUDIT_EVENT_KINDS`: which orchestration events must outlive a session/agent

## The problem

`deleteAgent` and `deleteProject` both `DELETE FROM orchestration_events WHERE manager_session_id = ?
OR worker_session_id = ?` per cascaded session — indiscriminately, regardless of what the event records.
`deleteSession` does NOT delete events at all (`orchestration_events` has no FK on either session-id
column) — it orphans them instead, which is a different failure: the row survives but
`listOrchestrationEventsBounded`/`listGateEvents`'s project-derivation join (session → task fallback)
resolves to `NULL` once the session row is gone, so an event with neither a live session nor a `taskId`
becomes permanently unfindable by any project-scoped read while still physically present.

## The classification principle

An event is **durable audit** iff its evidentiary value is realized *after* the episode it describes ends
— read later, by someone who wasn't watching live, to answer "what happened" (a security/compliance
action, an irreversible outcome, or an incident this codebase's own doc comments say previously "left no
trace"). It is **session-scoped bookkeeping** iff its only real readers are live-fleet watchers that need
it strictly during the episode (nudge/dedupe/backoff state, poll/schedule/wake mechanics) — once the
session/agent is gone, nothing of record is lost by its disappearing.

## The classification (62 of 124 `OrchestrationEventKind` members as of card b1da256d — re-measured directly against the live `DURABLE_AUDIT_EVENT_KINDS`/`ORCHESTRATION_EVENT_KIND_MEMBERSHIP` sets rather than incrementing the prior heading's number, which was itself already stale by one `OrchestrationEventKind` member before this card touched it)

Derived by reading every kind's own doc comment in `packages/shared/src/types.ts` plus the four existing
kind-groupings (`GATE_HISTORY_KINDS`, `EVENT_TRIGGER_EVENT_KINDS`, `ORCH_ACTIVITY_KINDS`,
`REPORT_RESOLVED_EVENT_KINDS`) as corroborating signal (several kinds already self-describe as
"audit-only").

- **Security / trust-boundary:** `credential_revoked`, `credential_undeliverable` (card f44cc187 — a
  reserved-name deny-list widening silently de-provisioning an already-live credential, same evidentiary
  shape and same `managerSessionId:""` filing posture as `credential_revoked`), `manager_manage`,
  `deploy`, `worker_gate`, `discovery_block_injection`, `engine_session_rotated`, `engine_session_id_refused` (card 081a51d2 — a refused attempt to adopt another session's engine id; trust-boundary forensic record, len+hash only), `engine_session_id_collision` (card 081a51d2 — a codex rollout id another row also holds was adopted; the record that makes the ADR 184fd82e collision detectable), `codex_auto_commit`, `ssh_command_run` (card 699fdbd9 — the per-call audit trail of agent-issued remote commands; evidence that must survive the calling agent's deletion), `ssh_host_key_repinned` (card 7b812c18 — a human moving an ssh connection's host-key pin, by live re-pin or manual edit; the record of every change to what the daemon trusts), `grants_repinned`, `agent_profile_rebind` (both already in `DURABLE_AUDIT_EVENT_KINDS` but previously missing from this list).
- **Cross-board / cross-project escalation trail** (the event is the audit LINK to another durable
  record; losing it breaks traceability even though the target task survives): `platform_escalate`,
  `escalation_triaged`, `audit_finding`, `workspace_audit_suggestion`, `cross_project_message`,
  `assistant_relay_message`, `session_message`, `session_steer_dropped` (card c965fe76 — a companion
  `session_steer` that declined to act on a live-but-superseded target; same evidentiary shape as
  `session_message`'s own sibling row for the identical condition, and must survive an agent delete for
  the same reason).
- **Gate / merge history** (feeds the Gates page; the historical record of what happened to code):
  `build_gate`, `build_gate_retry_attempt`, `build_gate_retry`, `build_gate_single_file_retry`,
  `build_gate_single_file_retry_attempt` (card 2ec00f6a — attempt 1's own verdict, written before the
  retry re-queues; the only durable record of attempt 1 while the retry waits),
  `merge_request`, `merge_done`, `merge_rejected`, `merge_cancelled`, `batch_merge_forfeited`,
  `batch_merge_branch_diverted`, `batch_merge_head_moved` (card 043d83d2 — the batch worktree's own HEAD
  (or uncommitted state) no longer matched the tip assembly itself pinned, a trust-boundary refusal naming
  a possible worker-writable ref tamper; same durability reasoning as its `batch_merge_branch_diverted`
  sibling immediately above), `batch_merge_ff_unverified` (card b801bad0, fix round — a security-
  relevant refusal/unverified-landing outcome on the batch fast-forward; a human reading it later, after
  the manager/workers involved are long gone, is the whole point), `kill_switch`,
  `merge_landing_started` (card `1ac74580` — the only durable trace that a confirm reached its own
  irreversible landing write before the session that filed it may be long gone; boot-reconcile reads it
  to tell "reviewed only" from "crashed after its own landing write" for a stale, re-tasked generation —
  see docs/decisions/1ac74580-merge-landing-started.md).
- **Incident / forensic record** (each one's own comment says it previously left no trace, or is the
  only record of an abnormal outcome): `session_died`, `session_recovery_abandoned`,
  `worker_report_undelivered`, `worker_exited_without_report`, `manager_exited_with_live_workers`,
  `fleet_resume_failed`, `manager_crash_resume_failed`, `parked_manager_workers_unresumed`,
  `deferred_input_superseded` (card `20ddf9da` — the only full copy of carried input a redirect replaced),
  `fleet_resume_entry_failed` (card `09e9ba29` — the per-entry sibling of `manager_crash_resume_failed`,
  filed once per `resumeFleetOnBoot` entry whose own processing threw, never batched),
  `rate_limit_bailed`, `usage_latch_cleared`, `session_message_gave_up`, `paste_length_loss`,
  `paste_tripwire_give_up`, `prompt_mismatch_unresolved`, `repeated_tool_call`,
  `permission_denied` (card `b3412074` — an auto-mode classifier denial; the manager nudge is throttled
  per session, so this row is the only complete record of every denial; its four sibling hook kinds
  `engine_notification`/`compaction_started`/`compaction_completed`/`turn_interrupted` are deliberately NOT
  durable — routine, higher-volume signals with no abnormal outcome to preserve),
  `codex_submit_unconfirmed`, `codex_boot_stuck`,
  `vault_index_lock_stale` (card `227d9f0b` — the only durable record that a vault auto-commit/shutdown-
  flush found a stuck `.git/index.lock`; filed `managerSessionId:""` since no session owns a vault
  watcher, so without this it would be unfindable by any project-scoped read the instant the filing
  daemon process cycles — there is no session/task row to lose here, only the explicit `detail.projectId`
  stamp this card's own call sites set),
  `vault_index_lock_cleared` (card `227d9f0b` round 2 — the paired CLEAR half of the kind above, filed the
  same `managerSessionId:""` way for the same reason; without durability here the "stuck → cleared"
  history for a given repo would lose its resolve half the instant the daemon process cycles),
  `claude_boot_dialog_stuck` (card `01160ae3` — claude's analog of `codex_boot_stuck`: the only durable
  trace that an unattended spawn hung on a blocking CLI dialog before SessionStart ever fired),
  `claude_boot_dialog_resolved` (card `b1da256d` — the RESOLVE half of the pair above; survives for the
  same reason its `claude_boot_dialog_stuck` counterpart does — a cascaded agent/session delete must not
  silently un-pair the two and leave an orphaned stuck row that now reads as never-resolved),
  `codex_unsupported_capability`,
  `harness_default_skipped` (card `961da6c6`: the only durable trace that a safety-scoped agent was kept on
  claude instead of the fleet's codex default), `companion_zero_reply_detected`,
  `code_graph_memory_recycled` (card `ba22005b` — named without "codescape" per the shipped-privacy
  guard; the only durable trace that the shared, cross-project `codescape serve` child was killed for
  crossing its memory ceiling; filed `managerSessionId:""` like `vault_index_lock_stale` above since no
  session owns it, but deliberately carries no `detail.projectId`
  at all — unlike that kind, this one isn't scoped to any single project; the child is shared daemon-wide),
  `code_graph_memory_recycle_suspended` (card `ba22005b` CR follow-up — the paired record for the
  product-ruled backstop: 3 consecutive unproductive respawns stop memory-based recycling for the rest of
  this supervisor lifetime; same filing posture as its sibling above, same reason),
  `manager_kickoff_dropped` (card `ab3c965d` — the MANAGER-scoped sibling of `session_message_gave_up`:
  a manager's turn-1 kickoff exhausted its give-up budget with no parent session to notify (no spawn path
  ever sets `parentSessionId` for role="manager"); the only durable trace that this happened at all, and
  the one a later content-matched confirming hook has nothing else to retract against; widened by card
  `5c2f8108` to also cover role="platform"),
  `manager_kickoff_dropped_resolved` (card `5c2f8108` — the RESOLVE half of the pair above, same
  survival reason as `claude_boot_dialog_resolved`: a cascaded agent/session delete must not silently
  un-pair the two and leave an orphaned drop row that now reads as never-resolved).
- **Spawn provenance:** `session_spawned` — the origin (ui / rest / boot-resume / resume / recycle / agent-tool) and caller of a session spawn. Read later, after the session or its agent is gone, to answer "who started that second Platform Lead?"; provenance is the whole value of the row.
- **Modal-hold release provenance** (card `78e64401`): `modal_hold_released` — who explicitly released a held session (human / manager / platform-lead), their session id and why. Provenance is the whole value of the row, so it must outlive the released session or the releaser.
- **Owner-interaction records** (ruled durable by the manager, `gen 345`: each is a record of an
  *owner* interaction — a decision asked for, an escalation crossing a board boundary, the owner's own
  brake being released; low volume, provenance is the whole value): `question_asked`,
  `request_escalated`, `task_held_cleared`.

Everything else — `worker_report` among them, ruled bookkeeping by the manager: its content is a worker's
*claim*, not a trust-boundary action, and it's the highest-volume kind in the whole enum — is
session-scoped bookkeeping, cascaded as before. ⚠️ The exact remaining count is NOT re-derived here (it
was "33" against the original 79-member baseline, itself already stale — see this record's heading); a
kind added between this record's writing and any later read may fall into neither this classification nor
`DURABLE_AUDIT_EVENT_KINDS`, and re-auditing the FULL kind population against "the classification
principle" above is its own task, out of scope for whichever card last touched this line.

## The mechanism

1. `deleteAgent`'s cascade excludes `DURABLE_AUDIT_EVENT_KINDS` from its `DELETE` — the row survives with
   a now-dangling session id, the same shape `deleteSession` already produces (see above).
2. `appendEvent` stamps `detail.projectId` at write time for these kinds (skipped when the caller already
   set one, e.g. `credential_revoked`'s existing `af08f7e8` stamp), deriving it from the session's
   `project_id` or, failing that, the task's — the same lookup the read-side join already does, just done
   proactively. `listOrchestrationEventsBounded` and `listGateEvents` fall back to
   `json_extract(detail_json,'$.projectId')` after session/task both fail to resolve.
3. `deleteProject` stays a full purge, deliberately, including durable kinds — a project delete makes
   every row under it unfindable by construction on every project-scoped read (there is no project left
   to scope to), so retaining them would be pure unbounded growth with zero possible reader, and would
   also be the answer to the "what bounds the table now" question: durable rows still die with their
   project, just not with a narrower agent/session delete.

## Do not

- Do not backfill `detail.projectId` onto rows written before this change — a row old enough to need it
  has, by construction, already lost the session/task that could have supplied it. Declined deliberately,
  not an oversight: those rows stay unfindable by project-scoped reads forever.
- Do not add a kind to `DURABLE_AUDIT_EVENT_KINDS` without updating this record's classification list —
  the reasoning here is what a later reader needs to judge a new kind consistently, not just the set
  membership.
- Do not read `deleteProject`'s continued full purge as an unexamined default — it is a deliberate policy
  call (see "the mechanism", point 3), not a gap.
