CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  vault_path TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  archived_at TEXT,
  -- Reserved/system project flag (the seeded "Loom Platform" home). 1 = hidden from the project
  -- picker (listProjects) but still admin/Mission-Control visible. Added to existing DBs via the
  -- idempotent migration below; NOT NULL + constant DEFAULT 0 backfills legacy rows to 0 (ordinary).
  reserved INTEGER NOT NULL DEFAULT 0,
  -- Reference-only repos a manager + its workers may READ but never own (JSON array of absolute host
  -- paths); repoPath stays the one primary repo. Added to existing DBs via the idempotent migration
  -- below; NOT NULL + constant DEFAULT '[]' backfills legacy rows to [] (mirrors connections/capabilities).
  reference_repos TEXT NOT NULL DEFAULT '[]',
  -- Deliberate no-build-gate declaration (card 58b0bb60): suppresses the per-merge "unverified: no
  -- gateCommand" warning for a project with no buildable code. Added to existing DBs via the idempotent
  -- migration below; NOT NULL + constant DEFAULT 0 backfills legacy rows to 0 (still warns, unchanged).
  no_gate_by_design INTEGER NOT NULL DEFAULT 0,
  -- Deny-glob merge-review warning (card d5d3bdc9): JSON array of globs that flag a WARNING (never a
  -- block) when worker_merge's branch diff ADDS a file under one. Added to existing DBs via the
  -- idempotent migration below; NOT NULL + constant DEFAULT backfills legacy rows to the same
  -- mockups/-catching default new projects get (unlike reference_repos, this default is non-empty).
  deny_globs TEXT NOT NULL DEFAULT '["mockups/**"]',
  -- Multi-repo epic (49136451) phase 1: WRITABLE repo registry (JSON array of {key,path,gateCommand?}),
  -- distinct from reference_repos (read-only). repo_path stays the one PRIMARY repo. Added to existing
  -- DBs via the idempotent migration below; NOT NULL + constant DEFAULT '[]' backfills legacy rows to []
  -- (mirrors reference_repos exactly).
  repos TEXT NOT NULL DEFAULT '[]',
  -- Card b98957e9: explicit vault-only fact, set once at creation; never re-derive it from
  -- repo_path/vault_path/isGitRepo again (see docs/decisions/b98957e9-…md — that heuristic
  -- misclassified a vault-only project the moment its folder became a git repo). Added to existing DBs
  -- via the idempotent migration below, which ALSO one-time-backfills legacy rows (see
  -- backfillVaultOnlyOnce) — NOT NULL + constant DEFAULT 0 here only covers a FRESH install, which
  -- never has pre-existing rows to backfill.
  vault_only INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT,                              -- NULL = plain | 'manager' | 'worker' | 'platform'
  description TEXT NOT NULL DEFAULT '',   -- human-facing blurb (UI only; never injected)
  allow_delta TEXT NOT NULL DEFAULT '[]', -- JSON string[] (permission allowlist delta)
  skills TEXT,                            -- JSON string[] | NULL (NULL = deliver all skills)
  model TEXT,                             -- model id | NULL (NULL = engine default)
  icon TEXT,                              -- UI icon | NULL
  browser_testing INTEGER NOT NULL DEFAULT 0, -- opt-in: inject a per-session Playwright MCP at spawn
  document_conversion INTEGER NOT NULL DEFAULT 0, -- opt-in: inject a per-session markitdown MCP at spawn
  restricted_tools INTEGER NOT NULL DEFAULT 0, -- opt-in: append the curated dangerous native tools to --disallowedTools at spawn (blast-radius control)
  no_commit INTEGER NOT NULL DEFAULT 0, -- declared no-commit role: 0-commit done auto-retires + skips the forgot-to-commit warning (lifecycle-only)
  connections TEXT NOT NULL DEFAULT '[]', -- JSON string[] of P1 connection ids the authenticated_request tool may use; [] = no access (unlike skills, absent/empty is NOT "all")
  -- agent-tooling P4: registry-capability grants (JSON {slug, connectionId?}[]) — RAW passthrough, never
  -- pre-bridged with browser_testing/document_conversion (see resolveProfileCapabilities). [] = none.
  capabilities TEXT NOT NULL DEFAULT '[]',
  -- bundled-profile customization base snapshot: JSON of the shipped def (sans id) at the user's last
  -- sync. NULL = unset (falls back to shipped at read time, like a missing skill base). Backfilled at boot
  -- by seedProfileBaseSnapshots for bundled-by-name rows; advanced on adopt/reset. Computed state only.
  base_snapshot TEXT,
  -- Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: which vendor CLI a session under this rig
  -- spawns as. NULL = "claude" (today's only harness, byte-identical spawn) — HUMAN-set only, same
  -- trust class as gateCommand (selects which binary gets spawned).
  harness TEXT,
  -- Card 2ef54430: opt-in custom codex model-provider endpoint (JSON {id,baseUrl?,connectionId?}). NULL =
  -- none. HUMAN-set only. Holds a Connection REFERENCE, never a key.
  codex_provider TEXT
, vault_write INTEGER NOT NULL DEFAULT 0);
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  startup_prompt TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  -- nullable Profile ref (also added to existing DBs via the idempotent migration below).
  -- plain TEXT (no FK), matching the migration's ADD COLUMN so fresh + migrated DBs converge.
  profile_id TEXT,
  -- Agent Runs R1: marks an agent API-exposable (allowlist-eligible). NOT NULL + constant DEFAULT 0 is
  -- legal on ALTER TABLE ADD COLUMN, so legacy rows backfill to 0 (not an endpoint). Fully additive —
  -- the flag changes NO spawn behavior. io_schema is an OPTIONAL JSON blob (NULL on non-endpoint agents).
  endpoint INTEGER NOT NULL DEFAULT 0,
  io_schema TEXT,
  -- Card caca806c: THE canonical home for the authenticated-egress connection-id allowlist + registry-
  -- capability grants (moved off profiles -- a profile is a shared cross-project rig, a Connection is
  -- already project-scoped). [] = no access (NOT "all"), mirrors the profile columns' own default/shape.
  connections TEXT NOT NULL DEFAULT '[]',
  capabilities TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL DEFAULT '',
  salt TEXT NOT NULL,                                   -- per-key random salt (hex)
  hash TEXT NOT NULL,                                   -- salted SHA-256 of the secret (hex) — never plaintext
  endpoint_agent_ids TEXT NOT NULL DEFAULT '[]',        -- JSON string[] of allowlisted endpoint-agent ids
  max_concurrent_runs INTEGER,                          -- per-key caps (NULL = uncapped); R3/R4 enforce
  daily_token_cap INTEGER,
  daily_spend_cap REAL,
  status TEXT NOT NULL DEFAULT 'active',                -- 'active' | 'paused' | 'revoked'
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
CREATE TABLE gateway_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  salt TEXT NOT NULL,                                   -- per-token random salt (hex)
  hash TEXT NOT NULL,                                   -- salted SHA-256 of the secret (hex) — never plaintext
  status TEXT NOT NULL DEFAULT 'active',                -- 'active' | 'paused' | 'revoked'
  created_at TEXT NOT NULL,
  rotated_at TEXT
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  session_id TEXT,                                      -- the ephemeral run session (1:1; NULL pre-spawn)
  key_id TEXT,                                          -- triggering API key (NULL in R2; R3 sets it)
  status TEXT NOT NULL DEFAULT 'queued',                -- queued|starting|running|completed|failed|timed_out|cancelled
  input_json TEXT NOT NULL DEFAULT 'null',              -- caller input (JSON)
  schema_json TEXT,                                     -- caller-supplied JSON Schema (NULL ⇒ freeform)
  result_json TEXT,                                     -- submit_result payload (NULL until completed)
  usage_json TEXT,                                      -- usage snapshot at teardown (NULL until then)
  transcript_ref TEXT,                                  -- retained transcript snapshot pointer
  error TEXT,                                           -- terminal error detail (failed/timed_out)
  -- Agent Runs R3: caller-supplied webhook URL (POSTed the run summary on a terminal transition) + the
  -- per-key idempotency token. Both NULL on R2 internal runs. Brought to existing R2 DBs by migrateRuns()
  -- (additive ALTER, exactly like the other post-phase migrations); fresh DBs get them via this CREATE.
  webhook_url TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE TABLE run_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  key_id TEXT,                                          -- the key the event concerns (NULL if not key-scoped)
  run_id TEXT,                                          -- the run it concerns (NULL for cap_rejected — none made)
  kind TEXT NOT NULL,                                  -- cap_rejected (+ optional future lifecycle markers)
  detail_json TEXT,                                    -- kind-specific JSON ({cap,limit,observed,agentId})
  created_at TEXT NOT NULL
);
CREATE TABLE session_usage_samples (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  agent_id TEXT,                                       -- nullable (defensive); LEFT JOIN agents for a display name
  model TEXT,                                          -- model id billed for this delta (NULL if unknown)
  ts TEXT NOT NULL,                                    -- ISO instant the sample was taken
  input_tokens INTEGER NOT NULL DEFAULT 0,             -- per-interval DELTAS (NOT cumulative) — sum directly
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0                     -- best-effort priced delta (unpriced model ⇒ 0)
, task_id TEXT);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  engine_session_id TEXT,
  -- @decision 08c81809 — durable counterpart to PtyHost.hasReachedReady (in-memory only, lost on
  -- restart): the ISO instant markReady first latched, or NULL if never. See Session.reachedReadyAt's
  -- own doc for why this, not engine_session_id, is the correct boot-time recycle-settle discriminator.
  reached_ready_at TEXT,
  title TEXT,
  cwd TEXT NOT NULL,
  process_state TEXT NOT NULL DEFAULT 'none',
  resumability TEXT NOT NULL DEFAULT 'unknown',
  busy INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_activity TEXT NOT NULL,
  last_error TEXT,
  -- phase-2 orchestration (also added to existing DBs via the idempotent migration below)
  role TEXT,
  -- opt-in browser-automation, pinned at spawn from the session's Profile (mirrors role): a
  -- per-session Playwright MCP is injected iff 1. Carried across every respawn (resume/fork/recycle).
  browser_testing INTEGER NOT NULL DEFAULT 0,
  -- opt-in document-conversion, pinned at spawn from the session's Profile (mirrors browser_testing): a
  -- per-session markitdown MCP is injected iff 1. Carried across every respawn (resume/fork/recycle).
  document_conversion INTEGER NOT NULL DEFAULT 0,
  -- restricted-tools, pinned at spawn from the session's Profile (mirrors browser_testing): the curated
  -- dangerous native tools are appended to --disallowedTools iff 1. Carried across every respawn.
  restricted_tools INTEGER NOT NULL DEFAULT 0,
  -- declared no-commit role, pinned at spawn from the session's Profile (mirrors browser_testing): NO
  -- spawn-time effect — read by the worker_report lifecycle (0-commit done auto-retires + skips the
  -- forgot-to-commit warning). Carried across every respawn (resume/fork/recycle).
  no_commit INTEGER NOT NULL DEFAULT 0,
  -- profile-resolved skill subset pinned at fresh spawn (JSON array of skill names); NULL = deliver all
  -- skills (today's behavior). Carried verbatim across every respawn (resume/fork/recycle) like role.
  skills TEXT,
  -- profile-resolved authenticated-egress connection-id allowlist, pinned at fresh spawn (mirrors
  -- browser_testing, NOT skills): '[]' = no access (the secure default — unlike skills, empty here is
  -- never "all"). Carried across every respawn (resume/fork/recycle).
  connections TEXT NOT NULL DEFAULT '[]',
  -- agent-tooling P4: registry-capability grants pinned at spawn (JSON {slug, connectionId?}[]), carried
  -- across every respawn (resume/fork/recycle) like browser_testing. [] on every legacy row (byte-identical).
  capabilities TEXT NOT NULL DEFAULT '[]',
  -- Multi-harness epic (df1f94b0) Phase 1, card 353f6dc4: which vendor CLI this session's pty runs,
  -- pinned at spawn from the session's Profile (mirrors browser_testing) and carried across every
  -- respawn (resume/fork/recycle) so a resumed Codex worker never silently respawns as claude. Nullable,
  -- no DEFAULT (mirrors repo_key's shape): NULL means "claude" — every legacy row keeps today's exact
  -- behavior with zero data migration.
  harness TEXT,
  -- Card 2ef54430: the codex model-provider endpoint pinned at spawn (JSON {id,baseUrl?,connectionId?}),
  -- carried across resume/recycle like harness. NULL on every legacy row. No index on this column.
  codex_provider TEXT,
  parent_session_id TEXT,
  task_id TEXT,
  worktree_path TEXT,
  branch TEXT,
  -- Card b866ab64: for a REVIEW spawn only, the sha this worker's branch was actually forked from (the
  -- reviewed branch's tip at spawn time) — see Session.reviewBaseSha's doc. NULL on every non-review spawn.
  review_base_sha TEXT,
  -- @decision 0eaaa693 — the worker's recorded cut base (fork point); see Session.cutBaseSha's doc.
  -- Nullable, no DEFAULT: NULL on every legacy row, grandfathered (never enforced) at merge time.
  cut_base_sha TEXT,
  -- @decision aaacafe4 — for a REVIEW spawn only, the task id this review is OF (usage-attribution only;
  -- never a card/mutex/lane binding) — see Session.reviewOfTaskId's doc. NULL on every non-review spawn.
  review_of_task_id TEXT,
  gen INTEGER DEFAULT 0,
  recycled_from TEXT,
  -- @decision 08c81809 — durable "settle in flight" marker, set on the PREDECESSOR row only (never
  -- fresh's own row) in the SAME transaction as fresh's recycled_from link (insertRecycleSuccessor), so
  -- a daemon restart mid-settle can be reconciled at boot instead of stranding the lineage forever.
  -- NULL = no recycle settle in flight for this session. See reconcileStrandedRecycleSettles.
  recycle_settle_pending_for TEXT,
  -- @decision 54434e27 — do not clear this before the LATER phase
  -- (finishReconcilingHaltedRecycleSuccessors) has actually completed the lineage, and never reference it
  -- from a base-schema index/constraint (crashes any upgraded DB that predates this column).
  halted_recycle_pending_for TEXT,
  ctx_input_tokens INTEGER,
  ctx_turns INTEGER,
  ctx_updated_at TEXT,
  model TEXT,
  rate_limited_until TEXT,
  rate_limit_deadline TEXT,
  -- Card dfef375f item 3 (the loop breaker): rolling re-cap counter, raw bookkeeping never projected
  -- onto Session (mirrors forcedPlain's own exclusion). Cleared alongside rate_limit_deadline on
  -- succeed/bail so a fresh episode starts a clean count.
  rate_limit_loop_last_cap_at TEXT,
  rate_limit_loop_recap_count INTEGER NOT NULL DEFAULT 0,
  -- Card dfef375f round 2 item 2: when the SAME session was last actually resumed (set by every real
  -- resume call site — RateLimitWatcher.resume(), the two REST clear routes — never by onRateLimited
  -- itself). stepLoopBreaker compares the NEXT cap's timestamp against this to decide whether that cap
  -- arrived "quick" (within loopBreakerQuickGapMs of its own resume), the signature of a resume that
  -- landed back in a still-capped account. Cleared alongside the other two loop-breaker columns above.
  rate_limit_loop_last_resumed_at TEXT,
  -- Card dfef375f round 3 item 1: durable "bailed, needs a human" marker — set by bailRateLimitEpisode,
  -- cleared by resumeAfterRateLimit's callers (the two REST clear routes) and onExit. Never referenced by
  -- a base-schema index/trigger/view (the exact P0 class this card avoids — see halted_recycle_pending_for's
  -- own comment above for the precedent). A bail nulls rate_limited_until, so this is the ONLY durable
  -- signal that a LIVE session's auto-resume has been abandoned and needs a human clear.
  rate_limit_bailed_at TEXT,
  -- Asleep-at-the-Wheel idle watchdog per-manager state (foundation; nothing reads it yet). Added to
  -- existing DBs via the idempotent migration below; mirrors the rate-limit columns above.
  idle_nudge_policy TEXT NOT NULL DEFAULT 'watching', -- 'watching' | 'snoozed' | 'suppressed'
  idle_nudge_snooze_until TEXT,                        -- ISO ts | NULL (silent until this passes)
  last_idle_nudge_at TEXT,                             -- ISO ts | NULL (last nudge fired)
  idle_nudge_unanswered INTEGER NOT NULL DEFAULT 0,    -- consecutive unanswered nudges
  -- The manager's own most recent idle_report('waiting'|'done') call, DISTINCT from last_idle_nudge_at
  -- (which paces re-nudge cadence and is read as "a nudge was actually sent"). The reset-on-activity
  -- check anchors on max(last_idle_nudge_at, idle_disposition_at) so an orchestration event the manager
  -- produced BEFORE this disposition call can never retroactively invalidate it (card 86c9bdbd).
  idle_disposition_at TEXT,                            -- ISO ts | NULL (last idle_report waiting/done call)
  -- ContextWatcher per-manager recycle-nudge state (parity with the idle-watchdog columns above): persist
  -- the last context-nudge time + unanswered count so the re-nudge cadence + escalate-after-cap survive a
  -- daemon restart. No snooze column (unlike idle): a context nudge is answered by RECYCLING, not snoozing.
  context_nudge_policy TEXT NOT NULL DEFAULT 'watching', -- 'watching' | 'escalated'
  last_context_nudge_at TEXT,                            -- ISO ts | NULL (last context-recycle nudge fired)
  context_nudge_unanswered INTEGER NOT NULL DEFAULT 0,   -- consecutive unanswered context nudges
  -- Per-project session Archive (mirrors projects.archived_at): the ISO instant a dead/exited
  -- session was archived out of the rail. NULL = not archived. Excluded from the live lists.
  archived_at TEXT,
  -- Opt-in Companion "lead mode" (Option B, no guardrails): read LIVE by resolveCompanionGrant on every
  -- call (mirrors vault_write, NOT browser_testing — no respawn needed for a toggle to take effect).
  -- HUMAN-only REST write (PUT /api/companion/:sessionId/lead-mode); legacy rows backfill to 0 (off).
  companion_lead_mode INTEGER NOT NULL DEFAULT 0,
  -- Spawn-origin marker (card 53edd8d5): 1 iff this manager was booted BY THE CRON SCHEDULER. Read by
  -- countLiveScheduledManagers — the Scheduler's OWN manager-cap budget, separate from the standing
  -- human/Lead-spawned fleet. Legacy rows backfill to 0 (never scheduler-spawned, correct for history).
  scheduled_spawn INTEGER NOT NULL DEFAULT 0,
  -- Resume-half memory-recall dedup gate (card ea648f89, hardened by finding 0e08c0b7): sha256 hex of the
  -- LAST framed project-memory / companion-memory block actually delivered to this session's resume/fork
  -- turn-injection (NULL = nothing delivered yet). Persisted (not an in-memory cache) so a repeat resume
  -- with an unchanged digest can skip re-enqueueing it EVEN ACROSS a daemon restart. Added to existing DBs
  -- via the idempotent migration below.
  last_project_memory_digest TEXT,
  last_companion_memory_digest TEXT,
  -- Card 343441bd: count of COMPLETED worker turns (the Stop/StopFailure setBusy(false) edge ONLY — see
  -- PtyHostEvents.onTurnCompleted's doc for why the other setBusy(false) sites are deliberately excluded).
  -- Used to detect a manager directive that ages past N real turns with no worker_report — see the
  -- staleDirective projection in mcp/orchestration.ts. Legacy rows backfill to 0 (no completed turns known).
  turn_seq INTEGER NOT NULL DEFAULT 0,
  -- Card 788ed7f4: an open "owner message left without a disposition" episode, manager/platform-only
  -- (idle_report's own role gate — see recordIdleReport). Set from the composer route's ownerText the
  -- FIRST time an owner-authored message lands with none already pending — never overwritten by a LATER
  -- owner message in the same episode (a "ok" following a real ask must not replace it) — only the count
  -- bumps. Cleared either by a disposition tool call (tasks_create/platform_escalate/question_ask/
  -- question_resolve) or by idle_report surfacing it once (fire-once-then-clear). NEVER the raw owner
  -- text beyond this bounded excerpt reaches a console/daemon-log line — see recordPendingOwnerMessage's
  -- own doc. Nullable, no DEFAULT: every legacy row backfills to "no open episode".
  pending_owner_msg_excerpt TEXT,
  pending_owner_msg_at TEXT,
  pending_owner_msg_count INTEGER NOT NULL DEFAULT 0
, vault_write INTEGER NOT NULL DEFAULT 0, repo_key TEXT, forced_plain INTEGER, context_exhausted_at TEXT);
CREATE TABLE orchestration_events (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  manager_session_id TEXT NOT NULL,
  worker_session_id TEXT,
  task_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT,
  seq INTEGER
);
CREATE TABLE orchestration_event_seq (
  n INTEGER PRIMARY KEY AUTOINCREMENT
);
CREATE TABLE mcp_call_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  router TEXT NOT NULL,
  tool TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  err_class TEXT
, attribution TEXT, agent_id TEXT, agent_type TEXT);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  column_key TEXT NOT NULL,
  position REAL NOT NULL DEFAULT 0,
  -- p0 (critical) → p3 (low); default p2 (normal). Added to existing DBs via migrateTasks() below.
  priority TEXT NOT NULL DEFAULT 'p2',
  -- owner-gated HOLD flag (idle-watchdog discount signal). Added to existing DBs via migrateTasks(); the
  -- NOT NULL + constant DEFAULT 0 backfills every legacy task row to "not held" in place.
  held INTEGER NOT NULL DEFAULT 0,
  -- manager-settable DEFERRED flag (idle-watchdog discount signal, orthogonal to held -- never checked
  -- by worker_spawn). Added to existing DBs via migrateTasks(); the NOT NULL + constant DEFAULT 0
  -- backfills every legacy task row to "not deferred" in place.
  deferred INTEGER NOT NULL DEFAULT 0,
  -- Provenance of the CURRENT held value (card 9b0373c0, Platform-Audit bb23d15a): 'human' | 'agent' |
  -- NULL (never set / held is currently false). Stamped SERVER-SIDE only -- never a client-suppliable
  -- field on any agent MCP tool -- so an agent can never forge 'human' to escape the clear-refusal guard
  -- in updateProjectTask (mcp/tasks.ts). NULLable (no NOT NULL/DEFAULT): a legacy row predates this
  -- column entirely; migrateTasks()'s ALTER TABLE ADD COLUMN backfills every pre-existing held=1 row to
  -- 'human' in place (held has always been documented owner-gated -- see Task.held's own doc), so a
  -- pre-migration hold isn't newly agent-clearable the moment this ships.
  held_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, repo_key TEXT, merged_sha TEXT, merged_repo_key TEXT, merged_date TEXT, merged_verification TEXT, deferred_until_task_id TEXT, deferred_stuck INTEGER NOT NULL DEFAULT 0, deferred_at TEXT, deferred_reason TEXT, deferred_items TEXT, deferred_until_event TEXT, version INTEGER NOT NULL DEFAULT 1, held_request_id TEXT, parent_id TEXT);
CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  -- Human-facing name (Schedules UI redesign). Mandatory on new creation (validated at the REST create
  -- surface + the builder); NULLABLE so a legacy row that predates names is not a migration hazard — it
  -- reads a derived default (describeCron(cron)) at the DB boundary (toSchedule).
  name TEXT,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  cron TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_fire_at TEXT NOT NULL,
  last_fired_at TEXT,
  created_at TEXT NOT NULL,
  -- What a fired schedule spawns (Platform Manager P5): 'manager' (default), 'auditor' (the dev
  -- read-and-file-only Platform Auditor, spawned via startAuditor), or 'workspace-auditor' (the
  -- end-user Workspace Auditor, spawned via startWorkspaceAuditor; B6). Plain TEXT — a new kind value
  -- needs no migration. Legacy rows backfill to 'manager'.
  kind TEXT NOT NULL DEFAULT 'manager',
  -- Deferral observability (card 53edd8d5): the instant this schedule most recently transitioned INTO a
  -- deferred (budget-gated) state, + the human reason. Both NULL = not currently deferred. Set by
  -- markDeferred ONLY on a transition (never every tick); cleared by markFired on the next successful fire.
  last_deferred_at TEXT,
  last_deferred_reason TEXT
, prompt TEXT, created_by TEXT);
CREATE TABLE wakes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  wake_at TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- The companion route (JSON {channel,chatId}) captured at SCHEDULE time via
  -- pty.getActiveTurnOrigin, or NULL for an ordinary wake. Nullable -- NULL is the byte-identical
  -- default (fires via plain enqueueStdin, exactly as before this column existed).
  route TEXT
);
CREATE TABLE pending_gate_ops (
  op_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,             -- "gate" | "merge" | "deploy" (card bed91595)
  key TEXT NOT NULL,               -- the PendingOpRegistry key ("gate:<workerSessionId>" / "merge:<workerSessionId>")
                                    -- — or, for "deploy" (which never goes through PendingOpRegistry),
                                    -- the same "<kind>:<sessionId>" naming convention purely for legibility;
                                    -- never queried against (see findPendingGateOpByOpId's own scoping)
  owner_session_id TEXT NOT NULL,  -- who gets the synthetic nudge: the worker for "gate", the manager for
                                    -- "merge"/"deploy"
  task_id TEXT,
  branch TEXT,
  started_at TEXT NOT NULL,
  project_id TEXT,                                 -- added by migratePendingGateOps on an upgraded DB
  state TEXT NOT NULL DEFAULT 'pending',            -- added by migratePendingGateOps on an upgraded DB
  surfaced_pending INTEGER NOT NULL DEFAULT 1,      -- added by migratePendingGateOps; legacy rows backfill
                                                     -- to 1 — under the OLD shape a row's mere EXISTENCE
                                                     -- meant "surfaced pending", so a leftover legacy row
                                                     -- must still be swept by reconcileOrphanedGateOps
  verdict TEXT,                                     -- added by migratePendingGateOps; 'pass'|'fail'|'error'|
                                                     -- 'cancelled'|'skipped' (card a228dfb5, "merge" rows
                                                     -- only), NULL until a "gate" op settles with one
  verdict_payload_json TEXT                         -- added by migratePendingGateOps; see PendingGateOpVerdict
);
CREATE TABLE poll_jobs (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES connections(id),
  path TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  interval_ms INTEGER NOT NULL,
  next_poll_at TEXT NOT NULL,
  last_polled_at TEXT,
  -- Dot-path into the fetched JSON body to the array of items (default '' = the body itself is the array).
  items_path TEXT NOT NULL DEFAULT '',
  -- Dot-path within ONE item to its stable unique id (default 'id').
  id_path TEXT NOT NULL DEFAULT 'id',
  -- The PREVIOUS successful poll's item-id snapshot (JSON string[]), NOT accumulated across polls — bounds
  -- storage to O(items-per-poll). NULL = never successfully polled (the next poll seeds the baseline and
  -- fires nothing — a fresh job must never replay the existing backlog as "new").
  cursor_json TEXT,
  -- 'wake' (nudge an existing session_id) or 'spawn' (fresh session in agent_id).
  mode TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id),
  agent_id TEXT REFERENCES agents(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Backoff counter (resets to 0 on any successful poll); the tick pushes next_poll_at out by
  -- interval_ms * 2^min(consecutive_failures, 5) instead of disabling on a transient failure.
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE event_triggers (
  id TEXT PRIMARY KEY,
  -- One of EVENT_TRIGGER_EVENT_KINDS (@loom/shared) -- a real OrchestrationEventKind already emitted on
  -- the bus today; validated at the REST create/update surface (deferred follow-on), not here.
  event_kind TEXT NOT NULL,
  -- Scope: NULL = every project; else only events whose owning session resolves to this project.
  project_id TEXT REFERENCES projects(id),
  -- 'wake' (nudge an existing target_session_id) or 'spawn' (fresh session in agent_id).
  mode TEXT NOT NULL,
  target_session_id TEXT REFERENCES sessions(id),
  agent_id TEXT REFERENCES agents(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  -- Watermark cursor into orchestration_events.seq (Db.listEventsSince) -- every event with seq <= this
  -- has already been considered by this trigger. 0 = never scanned.
  last_seq INTEGER NOT NULL DEFAULT 0,
  -- Dedupe/rate-guard: when this trigger last actually fired (a delivered wake/spawn), NULL if never.
  -- The dispatcher enforces its own anti-hammer floor off this, mirroring poll_jobs'
  -- consecutive_failures-driven backoff / MIN_POLL_INTERVAL_MS anti-hammer floor.
  last_fired_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE webhook_endpoints (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  source_type TEXT NOT NULL,          -- 'github' | 'stripe' | 'standard' | 'generic'
  secret_blob TEXT NOT NULL,          -- envelope ciphertext — NEVER plaintext
  mode TEXT NOT NULL,                 -- 'wake' (nudge an existing target_session_id) or 'spawn' (fresh session in agent_id)
  target_session_id TEXT REFERENCES sessions(id),
  agent_id TEXT REFERENCES agents(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_fired_at TEXT
);
CREATE TABLE webhook_deliveries (
  endpoint_id TEXT NOT NULL REFERENCES webhook_endpoints(id),
  delivery_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (endpoint_id, delivery_id)
);
CREATE TABLE platform_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  override_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE TABLE platform_config_history (
  id TEXT PRIMARY KEY,
  changed_keys TEXT NOT NULL,
  prior_json TEXT NOT NULL,
  next_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE project_config_history (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  changed_keys TEXT NOT NULL,
  prior_json TEXT NOT NULL,
  next_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE project_merge_gate_state (
  project_id TEXT NOT NULL,
  repo_key TEXT NOT NULL DEFAULT 'primary',
  ungated_since_last_pass INTEGER NOT NULL DEFAULT 0,
  gate_owed INTEGER NOT NULL DEFAULT 0,
  last_pass_at TEXT,
  last_pass_sha TEXT,
  recent_json TEXT NOT NULL DEFAULT '[]',
  last_failure_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, repo_key)
);
CREATE TABLE preset_prompts (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prompt TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE preset_prompt_suggestions (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  prompt TEXT NOT NULL,
  rationale TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE companion_bindings (
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'dm',
  created_at TEXT,
  -- Outbound-suppression flag (card 7578dea2) — see CompanionBinding.flaggedNonPrivate's own doc (shared
  -- types.ts) for the full rationale. Added to an existing DB by migrateCompanionBindingFlags() below.
  flagged_non_private INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE companion_allowed_senders (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT
);
CREATE TABLE companion_pairing_codes (
  code_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,          -- the companion session the grant targets
  channel TEXT NOT NULL,             -- the channel the code is valid on (redemption channel must match)
  grant_type TEXT NOT NULL,          -- 'dm-bind' (new dm binding) | 'group-sender' (add to a group allowlist)
  code_hash TEXT NOT NULL,           -- salted SHA-256 of the secret (hex) — NEVER plaintext
  code_salt TEXT NOT NULL,           -- per-code random salt (hex)
  minted_at INTEGER NOT NULL,        -- epoch ms
  expires_at INTEGER NOT NULL,       -- epoch ms (short TTL)
  consumed_at INTEGER,               -- epoch ms of single-use consumption (NULL = unused)
  consumed_by TEXT                   -- the authenticated sender id that redeemed it
);
CREATE TABLE companion_pairing_attempts (
  channel TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,     -- epoch ms — start of the current failed-attempt window
  locked_until INTEGER,              -- epoch ms — locked out until this instant (NULL = not locked)
  PRIMARY KEY (channel, sender_id)
);
CREATE TABLE gateway_auth_attempts (
  ip TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  locked_until INTEGER
);
CREATE TABLE companion_config (
  session_id TEXT PRIMARY KEY,               -- the bound companion session id this run-config keys on
  bot_token_blob TEXT NOT NULL,              -- envelope ciphertext (v1:iv:tag:ct) — NEVER plaintext
  channel TEXT NOT NULL DEFAULT 'telegram',  -- transport channel
  allowed_chat_id TEXT NOT NULL,             -- owner/allowlisted chat id (bootstraps the binding, like LOOM_COMPANION_CHAT_ID)
  chat_scope TEXT NOT NULL DEFAULT 'dm',     -- boot-binding authz scope ('dm' | 'group')
  heartbeat_interval_minutes INTEGER NOT NULL DEFAULT 0, -- proactive cadence in minutes (0 = off)
  heartbeat_prompt TEXT,                      -- framed proactive-prompt text (NULL ⇒ DEFAULT_HEARTBEAT_PROMPT)
  enabled INTEGER NOT NULL DEFAULT 1,         -- a disabled config is treated as OFF at boot
  provisioned INTEGER NOT NULL DEFAULT 0,     -- 1 ⇒ the provision endpoint minted the session (delete retires it)
  name TEXT NOT NULL DEFAULT '',              -- the companion's given name (baked into its startup prompt at creation)
  created_at TEXT,
  updated_at TEXT,
  -- Zero-reply detector (card 48e8d289): see CompanionConfigRow.lastChatReplyTurnSeq/zeroReplyAlertTurnSeq
  -- for the full contract. Both nullable, no NOT NULL/DEFAULT/index/FK referencing either — a legacy row
  -- backfills to NULL on the ADD COLUMN migration below, which reply-watch.ts's lazy-baseline path treats
  -- as "not yet observed" (never as an instant zero-turn streak), so an upgraded long-lived companion can
  -- never trip the alert on its very first post-migration turn.
  last_chat_reply_turn_seq INTEGER,
  zero_reply_alert_turn_seq INTEGER,
  -- Card a8480338: 1 ⇒ this session's bootstrap Telegram binding has ALREADY been genuinely seeded once
  -- (either by factory.ts's env-bootstrap path the first time it ever saw zero bindings, or by the
  -- provision endpoint minting the session's own binding directly) — a DIFFERENT fact than "a binding
  -- currently exists". Once set, factory.ts's bootstrap-seed NEVER fires again for this session, even
  -- after every binding is later deleted (an owner revoke) — without this, re-seeding keyed on "zero
  -- bindings right now" would silently UNDO a deliberate revoke on the next gateway build (daemon restart).
  -- DEFAULT 0 here (a brand-new row has never been seeded yet); see COMPANION_CONFIG_ADDED_COLUMNS below for
  -- why an existing DB's ADD COLUMN backfill uses a DIFFERENT default.
  bindings_seeded INTEGER NOT NULL DEFAULT 0,
  -- Card 1837a542: owner opt-in AUTO-RECYCLE on context exhaustion. HUMAN-only (REST + UI), default 0 (OFF);
  -- no index/FK references it, so the additive ADD COLUMN migration below is its only upgrade path.
  auto_recycle_on_exhaustion INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE companion_reminders (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  cron TEXT NOT NULL,
  prompt TEXT NOT NULL,
  label TEXT,
  route TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE companion_voice_prefs (
  session_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  sender_id TEXT NOT NULL DEFAULT '',
  stt_lang TEXT,
  tts_lang TEXT,
  tts_voice TEXT,
  voice_replies INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE companion_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  author TEXT NOT NULL,       -- 'user' | 'companion'
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  via_voice INTEGER NOT NULL DEFAULT 0,  -- 1 iff this inbound turn's text is a voice-note STT transcript
  conversation_seq INTEGER NOT NULL DEFAULT 1,  -- which conversation this turn belongs to (see companion_conversations)
  proactive INTEGER NOT NULL DEFAULT 0  -- 1 iff this outbound reply's turn was a daemon-driven heartbeat/reminder/attention-push submit (proactive event-line producer) — always 0 for author='user'
);
CREATE TABLE companion_conversations (
  session_id TEXT NOT NULL REFERENCES sessions(id),
  seq INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  PRIMARY KEY (session_id, seq)
);
CREATE TABLE companion_capability_grants (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  project_id TEXT,
  mode TEXT NOT NULL DEFAULT 'read',
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  auth_scheme TEXT NOT NULL,
  secret_blob TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- OAuth2 (agent-tooling epic P5a) — NON-SECRET columns only; an 'oauth2' row's secret_blob holds the
  -- JSON token bundle {clientSecret,accessToken,refreshToken,expiresAt}, still ONE envelope blob (reuses
  -- the same encrypt-at-rest path as api-key/bearer's raw-string secret). NULL/0 on every api-key/bearer
  -- row (unused by those schemes) — byte-identical for every row that predates this phase. Added to
  -- existing DBs by migrateConnections() below (fresh installs already have them via this CREATE TABLE).
  provider TEXT,
  client_id TEXT,
  auth_url TEXT,
  token_url TEXT,
  scopes TEXT,
  token_expires_at TEXT,
  oauth_needs_reauth INTEGER NOT NULL DEFAULT 0,
  -- Project scope (card f2abce7e). NULL = GLOBAL — reachable by any profile that allowlists it, exactly as
  -- every connection behaved before this column existed (every pre-f2abce7e row backfills to NULL here).
  -- Set = usable ONLY by that project's own sessions (see connections/store.ts isConnectionUsableByProject
  -- and the resolution seams in connections/request.ts + index.ts's resolveConnectionSecret) — fail-closed:
  -- a cross-project session whose profile allowlists this id resolves NOTHING. Added to existing DBs by
  -- migrateConnections() below (fresh installs already have it via this CREATE TABLE). No FK (matches
  -- companion_capability_grants.project_id) — deleteProject deletes the project's scoped connections itself
  -- (one a poll job of another project's agent still references is kept, FK-safe).
  project_id TEXT,
  -- SSH connection type (design record a3d5c7f4) — NON-SECRET columns only; an 'ssh' row's secret_blob
  -- holds the envelope-encrypted, PASSPHRASE-FREE private key (the same column every other scheme's
  -- secret/token-bundle already uses — no new secret column). NULL/0/'[]' on every pre-ssh row (unused by
  -- api-key/bearer/oauth2). Added to existing DBs by migrateConnections() below (fresh installs already
  -- have them via this CREATE TABLE). No index on any of these — see CLAUDE.md's "no base-schema index
  -- may reference a migration-added column" rule.
  ssh_port INTEGER,
  ssh_user TEXT,
  ssh_host_key_fingerprint TEXT,
  ssh_read_only INTEGER NOT NULL DEFAULT 1,
  ssh_shell_syntax INTEGER NOT NULL DEFAULT 0,
  ssh_command_allowlist TEXT NOT NULL DEFAULT '[]',
  ssh_risky_patterns TEXT NOT NULL DEFAULT '[]',
  -- Opt-in plain http for a private/LAN host (card 1d882a8c). 0 on every pre-card row = https only. Added to
  -- existing DBs by migrateConnections() (CONNECTION_ADDED_COLUMNS); no index on it.
  allow_plain_http INTEGER NOT NULL DEFAULT 0,
  -- Owner-chosen header name carrying an api-key secret (card 0683ac4d). NULL = X-API-Key. Added to existing
  -- DBs by migrateConnections() (CONNECTION_ADDED_COLUMNS); no index on it.
  api_key_header TEXT
);
CREATE TABLE capability_defs (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  transport TEXT NOT NULL DEFAULT 'stdio',
  kind TEXT NOT NULL,                        -- 'node-package' | 'python-venv' | 'bundled' | 'command' | 'github-binary' | 'npm-pinned'
  provision_json TEXT NOT NULL,              -- kind-specific recipe (JSON)
  tool_allowlist_json TEXT NOT NULL DEFAULT '[]', -- JSON string[] of MCP tool names for --allowedTools
  wants_scratch_dir INTEGER NOT NULL DEFAULT 0,
  requires_connection INTEGER NOT NULL DEFAULT 0,
  secret_env_var TEXT,                       -- env var name the P1 secret is injected under; NULL if N/A
  pass_env_json TEXT NOT NULL DEFAULT '[]',  -- card fafae623: extra env KEY NAMES the launcher also forwards
  created_at TEXT NOT NULL
);
CREATE TABLE project_links (
  id TEXT PRIMARY KEY,
  project_a_id TEXT NOT NULL REFERENCES projects(id),
  project_b_id TEXT NOT NULL REFERENCES projects(id),
  created_at TEXT NOT NULL
);
CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),  -- CURRENT routing target, NOT provenance: reparentQuestions
                                            -- (below) unconditionally rewrites this on every manager/Lead recycle,
                                            -- so a row's session_id reflects whichever seat is LIVE now, not who
                                            -- filed it. See filed_by_session_id (card cb7d6998) for the filer.
  filed_by_session_id TEXT,                -- the ORIGINAL filing session id, set ONCE at insert, NEVER touched by
                                            -- reparentQuestions — deliberately no REFERENCES (a soft, historical
                                            -- pointer, like task_id below: the filing session may later be
                                            -- hard-deleted without orphaning this row). NULL on a legacy row
                                            -- created before this column existed — see QUESTION_ADDED_COLUMNS'
                                            -- own doc for why that NULL is unrecoverable, not just unset.
  project_id TEXT NOT NULL REFERENCES projects(id),
  type TEXT NOT NULL DEFAULT 'decision',   -- 'decision' | 'input' | 'permission' | 'credential' | 'notice'
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  options_json TEXT,
  recommendation TEXT,
  task_id TEXT,                            -- soft link to tasks(id) — deliberately no FK, see doc above
  permission_action TEXT,
  permission_scope TEXT,                   -- 'once' | 'standing', 'permission' type only — maps to
                                            -- Question.permissionScopeHint (card 6d5a6280): the ASKING
                                            -- AGENT's typed suggestion, never the human's decision. See
                                            -- decided_scope below for what was actually granted.
  permission_expires_at TEXT,
  decided_scope TEXT,                      -- 'once' | 'standing', the human's ANSWER-TIME grant; set only
                                            -- on decision='authorize' (fix(mcp): persist/surface scope+expiry)
  decided_expires_at TEXT,                 -- absolute ISO expiry paired with decided_scope; advisory only —
                                            -- see Question.decidedExpiresAt's doc
  answered_via TEXT,                       -- 'human' only when the human REST answer route wrote the answer
  credential_env_var TEXT,
  secret_blob TEXT,                        -- envelope ciphertext (v1:iv:tag:ct), 'credential' type only —
                                            -- NEVER mapped into the Question object (see toQuestion)
  provision_target TEXT,                   -- ask-time JSON {connection:{name,host},binding?:{profileId}} —
                                            -- credential auto-provisioning v1 (card 193de09e), INTENT only
  provision_connection_id TEXT,            -- set ONLY by the answer boundary once provisioned
  provision_binding_state TEXT,            -- 'pending' | 'applied' once provisioned; NULL ('none') otherwise
  fulfillment_target TEXT,                 -- ask-time JSON {profileId,key,expectedValue?} — grant-fulfilment
                                            -- observation (card 3880f783), 'permission' type only, INTENT only
  state TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'answered' | 'consumed' | 'cancelled' | 'notice'
  chosen_option TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT,
  consumed_at TEXT,
  last_surfaced_state TEXT,                -- decisions-relay dedup signature (card 0c1365d0), NULL = never surfaced
  last_surfaced_at TEXT,
  cancelled_reason TEXT,                   -- question_cancel/dismiss (only ever set alongside state='cancelled')
  cancelled_by TEXT,                       -- 'agent' | 'human'
  cancelled_at TEXT,
  attachments_json TEXT                    -- card 432765ab: StoredQuestionAttachment[] JSON, NULL for a row
                                            -- with no attachments. Carries the absolute original/store paths
                                            -- internally — toQuestion NEVER maps it verbatim; see its own
                                            -- attachments-mapping for the public-safe projection.
, escalated_at TEXT, acknowledged_until TEXT, read_at TEXT, dismissed_at TEXT);
CREATE TABLE delivered_credentials (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  credential_env_var TEXT NOT NULL,
  secret_blob TEXT NOT NULL,               -- envelope ciphertext (v1:iv:tag:ct) — same shape as
                                            -- questions.secret_blob; NEVER mapped into any agent-reachable
                                            -- or human-REST-listed shape (see toDeliveredCredentialSummary)
  source_question_id TEXT,                 -- soft link to questions(id) — no FK, may outlive it
  delivered_at TEXT NOT NULL,              -- = the answering question's answered_at
  revoked_at TEXT,
  revoked_by TEXT,                         -- 'human' — this row is only ever revoked human-side
  revoked_reason TEXT,
  -- Card f44cc187: set ONCE, permanently, the first time resolveCredentialSessionEnv finds this row's
  -- credential_env_var reserved/invalid (a deny-list widening can silently de-provision an already-live
  -- credential). Dedupe key for BOTH the once-per-row durable credential_undeliverable event and the
  -- per-spawn console log (see markCredentialUndeliverableNotified's own doc) -- never cleared, never
  -- re-fires for the same row. NULL for every row that has never hit the backstop. Added to existing DBs by
  -- migrateDeliveredCredentialsAddedColumns() below (fresh installs already have it via this CREATE TABLE).
  undeliverable_notified_at TEXT
);
CREATE TABLE task_relations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  -- blocks: from BLOCKS to. discovered-from: from was discovered while working to. related: stored once, from < to.
  from_task_id TEXT NOT NULL,
  to_task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  -- Two INDEPENDENT bits on a blocks edge (tasks/edge-state.ts): declared = the user's explicit dependency
  -- (blockedBy/blocks writes only; also 1 on related/discovered-from rows), gates_deferral = backs the
  -- target's deferredUntilTaskId alias (alias writes + auto-release only). released = history only: the alias
  -- auto-released this edge and nothing declared it (display-only, never a live dependency). A row exists iff
  -- any of the three is set. NOTE: unreleased shape — a dev LOOM_HOME that booted an earlier draft keeps its
  -- old task_relations columns (CREATE TABLE IF NOT EXISTS); recreate it (drop the table) there.
  declared INTEGER NOT NULL DEFAULT 0,
  gates_deferral INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK (declared = 1 OR gates_deferral = 1 OR released = 1),
  UNIQUE (from_task_id, to_task_id, type)
);
CREATE TABLE card_policy_waivers (
  task_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  requirement_kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  waived_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, policy_id, requirement_kind)
);
CREATE TABLE card_policy_waivers_v2 (
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  requirement_kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  waived_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, project_id, policy_id, requirement_kind)
);
CREATE TABLE card_policy_matches (
  task_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (task_id, policy_id)
);
CREATE TABLE card_policy_matches_v2 (
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (task_id, project_id, policy_id)
);
CREATE TABLE project_memory (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  key TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,      -- pinned notes ride IN FULL on every kickoff, NEVER evicted
  tags TEXT NOT NULL DEFAULT '[]',        -- JSON string[]
  version INTEGER NOT NULL DEFAULT 1,     -- monotonic CAS token (card a5f98bb4) — +1 on every write, in SQL
  request_ids TEXT,                       -- nullable JSON string[] of linked Request ids (card e6d270b3);
                                           -- NULL means "links nothing" — resolved against the LIVE requests
                                           -- store at read time, never frozen here (see toProjectMemoryEntry
                                           -- + sessions/project-memory-request-links.ts)
  trigger_glob TEXT NOT NULL DEFAULT '',  -- card aeec1880: optional path-glob predicate gating a pinned
                                           -- note's delivery to a matching kickoff; '' (mirrors title's own
                                           -- empty-means-unset convention) = no predicate, behaves exactly
                                           -- like an ordinary pinned note. See ProjectMemoryEntry.triggerGlob.
  -- @decision 57a91801 — gates kickoff delivery only; see ProjectMemoryEntry.expiresAt's own doc + the
  -- decision record for the full contract (eviction/dedup/deletion are all unaffected by this field).
  expires_at TEXT NOT NULL DEFAULT '',    -- optional ISO expiry; '' (same empty-means-unset convention as
                                           -- trigger_glob above) = never expires.
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_retrieved_at TEXT,                 -- NULL until first retrieved; feeds LRU-by-retrieval eviction
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(project_id, key)
);
CREATE TABLE project_memory_history (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  memory_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,               -- the project_memory.version this transition PRODUCED (old_text was version-1's text, new_text is this version's)
  old_text TEXT NOT NULL,
  new_text TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE mainline_landed_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_key TEXT NOT NULL,
  branch TEXT NOT NULL,
  tip TEXT NOT NULL,
  base TEXT NOT NULL,
  landed_at TEXT NOT NULL,
  worker_landed_tip TEXT,
  worker_branch TEXT
);
CREATE TABLE batch_landed_worker_tips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_key TEXT NOT NULL,
  worker_branch TEXT NOT NULL,
  worker_landed_tip TEXT NOT NULL,
  landed_sha TEXT NOT NULL,
  landed_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE project_memory_fts USING fts5(
  title, text, content='project_memory', content_rowid='rowid'
);
CREATE INDEX idx_mcp_call_log_session ON mcp_call_log(session_id, id);
CREATE INDEX idx_mcp_call_log_started ON mcp_call_log(started_at);
CREATE INDEX idx_event_triggers_enabled ON event_triggers(enabled);
CREATE INDEX idx_webhook_deliveries_received_at ON webhook_deliveries(received_at);
CREATE INDEX idx_platform_config_history_created_at ON platform_config_history(created_at);
CREATE INDEX idx_project_config_history_project_created ON project_config_history(project_id, created_at);
CREATE INDEX idx_preset_prompts_position ON preset_prompts(position);
CREATE INDEX idx_preset_prompt_suggestions_position ON preset_prompt_suggestions(position);
CREATE UNIQUE INDEX idx_companion_bindings_route ON companion_bindings(channel, chat_id);
CREATE UNIQUE INDEX idx_companion_bindings_session_channel ON companion_bindings(session_id, channel);
CREATE UNIQUE INDEX idx_companion_allowed_senders_route ON companion_allowed_senders(session_id, channel, sender_id);
CREATE UNIQUE INDEX idx_companion_voice_prefs_route ON companion_voice_prefs(session_id, channel, chat_id, sender_id);
CREATE INDEX idx_companion_messages_session ON companion_messages(session_id, channel, created_at);
CREATE INDEX idx_companion_conversations_session ON companion_conversations(session_id, seq);
CREATE UNIQUE INDEX idx_companion_grants_scope
  ON companion_capability_grants(session_id, capability, project_id);
CREATE UNIQUE INDEX idx_project_links_pair ON project_links(project_a_id, project_b_id);
CREATE INDEX idx_questions_session ON questions(session_id, state);
CREATE INDEX idx_questions_state_answered ON questions(state, answered_at);
CREATE INDEX idx_delivered_credentials_project ON delivered_credentials(project_id, revoked_at);
CREATE INDEX idx_agents_project ON agents(project_id, position);
CREATE INDEX idx_api_keys_project ON api_keys(project_id, created_at);
CREATE INDEX idx_runs_project ON runs(project_id, created_at);
CREATE INDEX idx_runs_session ON runs(session_id);
CREATE INDEX idx_runs_status ON runs(status);
CREATE INDEX idx_run_events_project ON run_events(project_id, created_at);
CREATE INDEX idx_usage_samples_ts ON session_usage_samples(ts);
CREATE INDEX idx_usage_samples_project ON session_usage_samples(project_id, ts);
CREATE INDEX idx_schedules_due ON schedules(enabled, next_fire_at);
CREATE INDEX idx_wakes_due ON wakes(wake_at);
CREATE INDEX idx_companion_reminders_session ON companion_reminders(session_id, enabled);
CREATE INDEX idx_sessions_agent ON sessions(agent_id, last_activity DESC);
CREATE INDEX idx_tasks_project ON tasks(project_id, column_key, position);
CREATE INDEX idx_task_relations_to ON task_relations(to_task_id, type);
CREATE INDEX idx_task_relations_project ON task_relations(project_id, type);
CREATE INDEX idx_orch_events_mgr ON orchestration_events(manager_session_id, ts);
CREATE INDEX idx_orch_events_worker ON orchestration_events(worker_session_id, ts);
CREATE INDEX idx_orch_events_kind ON orchestration_events(kind, worker_session_id);
CREATE INDEX idx_orch_events_delivered_msgid
  ON orchestration_events(json_extract(detail_json, '$.msgId'))
  WHERE kind = 'session_message_delivered';
CREATE INDEX idx_project_memory_project ON project_memory(project_id, pinned, last_retrieved_at);
CREATE INDEX idx_project_memory_history_key ON project_memory_history(project_id, key, updated_at);
CREATE INDEX idx_mainline_landed_commits_tip ON mainline_landed_commits(project_id, repo_key, branch, tip);
CREATE INDEX idx_mainline_landed_commits_branch_id ON mainline_landed_commits(project_id, repo_key, branch, id);
CREATE INDEX idx_batch_landed_worker_tips_lookup ON batch_landed_worker_tips(project_id, repo_key, worker_branch, worker_landed_tip);
CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
CREATE INDEX idx_tasks_parent ON tasks(parent_id);
CREATE INDEX idx_mainline_landed_commits_worker_branch ON mainline_landed_commits(project_id, repo_key, worker_branch, worker_landed_tip);
CREATE UNIQUE INDEX idx_runs_idempotency ON runs(key_id, idempotency_key) WHERE idempotency_key IS NOT NULL AND status NOT IN ('failed','timed_out','cancelled');
CREATE INDEX idx_companion_messages_conversation ON companion_messages(session_id, conversation_seq);
CREATE INDEX idx_questions_task ON questions(task_id);
CREATE INDEX idx_questions_pending_unescalated ON questions(created_at) WHERE state = 'pending' AND escalated_at IS NULL;
CREATE INDEX idx_usage_samples_task ON session_usage_samples(task_id);
CREATE TRIGGER project_memory_ai AFTER INSERT ON project_memory BEGIN
  INSERT INTO project_memory_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
END;
CREATE TRIGGER project_memory_ad AFTER DELETE ON project_memory BEGIN
  INSERT INTO project_memory_fts(project_memory_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
END;
CREATE TRIGGER project_memory_au AFTER UPDATE OF title, text ON project_memory BEGIN
  INSERT INTO project_memory_fts(project_memory_fts, rowid, title, text) VALUES ('delete', old.rowid, old.title, old.text);
  INSERT INTO project_memory_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
END;
