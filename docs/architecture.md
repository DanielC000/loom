# Loom Rust port: architecture sketch (P1)

Card `5649d776`, Rust plan P1. This is a design sketch, not a spec: it fixes the crate map, the concurrency, error and contract models, answers the four CONDITIONAL triage questions, and lists what P2(b) must test. It binds the port only until a test disproves it; where it departs from the plan's §5.1 sketch it says so (section 8). Its inputs were the plan (`Design/Rust Rewrite — Research & Plan (2026-11-06)` §5.1 and §5.2), App A/B, the Decision Triage note, the PTY spike results (`spikes/pty-host/RESULTS.md`), the judge (`judge/`) and the TS source at the frozen `v0.32.0` checkout.

Facts read from the TS source are marked (TS). Anything inferred rather than read is marked (inferred) and is a risk in section 9. Nothing here has been run.

## 1. Design rules

These turn the CLAUDE.md principles into rules a reviewer can check on a diff.

- **One owner per piece of mutable state.** State is owned by one task or thread and reached by message. No `Arc<Mutex<_>>` around domain state. A `std` lock guard never lives across `.await` (workspace lint `clippy::await_holding_lock = deny`).
- **Pure core, thin shell.** Decisions (drain planning, config resolution, FSM transitions, gate admission, commit-subject coercion, anchor parsing) are plain functions over plain data with table tests. Effects (PTY, SQLite, git, HTTP) sit at the edge and are driven by those decisions.
- **A trait only where a second implementation exists today.** Today that is `PtyBackend` alone (the real ConPTY/POSIX backend and an in-memory fake for actor tests). `Engine` is a concrete claude adapter: the codex harness (inventory row H02) is port-later, so it has one implementation now, and the trait is extracted when codex is ported. There is no `Clock` trait: time is `tokio::time::Instant`, and tests run under `tokio::time::pause`. SQLite is not behind a trait: tests use an in-memory database.
- **The wire is the contract, the Rust shape is not.** Field names, absent-vs-null, number formatting, status codes and error bodies are fixed by the TS daemon and the judge goldens. Rust types serve them, never the reverse.
- **Fail closed at every trust boundary.** An authorization decision is a `Result`; the default arm denies; human-only operations are unreachable from agent surfaces by type (section 5.3).
- **No `unwrap`/`expect` outside tests** (workspace lints `unwrap_used`, `expect_used`, `panic` denied in non-test code). `unsafe` only in `loom-pty` and `loom-git` containment, each block with a `// SAFETY:` line and manager sign-off.

## 2. Crate map

One Cargo workspace, one binary. Crates are cut along three lines only: a different change rate (engine adapters follow Claude Code releases), a trust boundary (keys, MCP/gateway tiers), or heavy independent dependencies (PTY, MCP SDK, Telegram). Anything else is a module inside the crate that uses it. Satellites that have no such line start as modules and are promoted only when one appears.

| Layer | Crate | Owns | Depends on |
|---|---|---|---|
| L0 | `loom-contract` | serde/schemars wire types for REST, WS, MCP and hook payloads; ids as newtypes; `ProcessState`/`Resumability`/role enums; config layers and the single `resolve_config`; the `ErrorKind` classification trait. No I/O, no async. | `serde`, `schemars` |
| L1 | `loom-store` | The SQLite file: DB thread, idempotent migrations (all 61 ported one-for-one), FTS5, one repository module per aggregate (projects, tasks, sessions, events, memory, gates, ledger). | contract, `rusqlite` |
| L1 | `loom-pty` | A byte stream and a process tree. `PtyBackend` trait, ConPTY/POSIX backends, DSR reply, job object or process group per session, graceful and hard kill, descendant sweep. Never interprets output. | `portable-pty`, `windows-sys`, `sysinfo` |
| L1 | `loom-git` | Bounded `git` CLI runner with containment (the `canonicalGit` equivalent), worktree create/remove, merge and quarantine, watermark and trust ledger, dep provisioning. | contract, store, `process-wrap`, `diffy` |
| L1 | `loom-keys` | Secret envelope, API-key and gateway-token hashing, connections' credential storage. A trust boundary, so its own crate with a small public surface. Consumers: `loom-gateway` (token and key checks), `loom-mcp` (the connection-backed `authenticated_request` tool), `loom-engine` (env for a spawn that is bound to a connection). | contract, store |
| L2 | `loom-engine` | The volatile external contract with the `claude` CLI: spawn recipe, argv and env scrub, ordering of flags, footer and mode reading, prompt-echo detection, transcript readers, settings and hook config writers. The screen, echo and argv logic is pure and tested against the spike's recorded corpus; the transcript readers and the settings and hook writers do file I/O and run on the blocking policy of section 3.4. A concrete adapter now; a trait is extracted when codex (H02) is ported. | contract, pty (data types only), keys |
| L2 | `loom-session` | One actor per live session, the `Phase` machine, drain/coalescing planner, kickoff delivery, resume/fork/recycle, `SessionRegistry`. Boot reconcile of the session rows lives here; the derivation of crash-orphaned workers (exited, resumable, parented to a manager, task non-terminal) is orchestration knowledge (TS `orchestration/crash-orphaned-workers.ts`) and lives in `loom-orchestration`, which asks `loom-session` to resume what it names. | contract, store, pty, engine |
| L2 | `loom-orchestration` | Workers and managers, gate semaphore and gate runner, merge landing, wakes, scheduler and cron, event triggers, restart intent, watchers. Subscribes to session events; never called by session. | contract, store, session, git |
| L2 | `loom-vault`, `loom-skills`, `loom-companion` | Vault versioner/reader and anchor lint; skills store and injection; Telegram companion. Each is a crate because of its own dependency set (`notify`, `reqwest`/`frankenstein`). | contract, store (+ session for companion) |
| L3 | `loom-mcp` | A tool registry as data (tool name, input schema, role set, registration condition), the six role routers built from it (eight in TS, minus the dropped Operator and agent-runs routers, A06 and R01), and the only adapter over `rmcp`. | contract, session, orchestration, store, `rmcp` |
| L3 | `loom-gateway` | axum app: REST routes, `/ws/term/:id`, `/ws/fleet`, `/ws/companion/:id`, static `web/dist`, trust tiers, `/internal/*` including `POST /internal/hook`. | contract, session, orchestration, mcp, `axum`, `tower-http` |
| L4 | `loom` (bin) | Composition root and CLI: builds `Store`, `SessionRegistry`, `GateSemaphore`, wires events, starts the gateway; subcommands `start`, `stop`, `service`, `update`, and `hook` (the hook-relay and lint hooks, section 6.4). | everything |

Dependency rules, each enforceable by `cargo deny` or a one-line CI check on `cargo metadata`:

1. A crate depends only on lower layers, never on its own layer except where the table lists it.
2. Only `loom-mcp` depends on `rmcp`; only `loom-gateway` depends on `axum`; only `loom-store` on `rusqlite`; only `loom-pty` on `portable-pty` and `windows-sys`. A version bump of any of these touches one crate.
3. `loom-session` does not know `loom-orchestration` exists. It publishes `SessionEvent`s through an `EventSink` trait it defines; orchestration implements it. This is what keeps the two L2 crates acyclic. **Events with semantics are never carried on a lossy channel.** A `tokio::sync::broadcast` drops the oldest items for a slow receiver (`RecvError::Lagged`), and a dropped `worker_report` or exit would silently stall a merge. So the sink is either a per-subscriber bounded `mpsc` (the sender awaits, so a slow subscriber back-pressures the actor rather than losing the event) or the durable event row written to the store first and a wake-up second, with the subscriber re-reading from its last seen event id on every wake-up and on boot. Reports, exits, idle, context-exhausted and rate-limit transitions are durable events. `broadcast` is for terminal-viewer output fan-out only, where dropping a slow viewer is the intended policy.

### 2.1 Interfaces between crates

Sketches of the seams, not final signatures. Every method that can fail returns the crate's own error enum (section 4).

```rust
// loom-pty
pub trait PtyBackend: Send + Sync + 'static {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError>;
}
pub struct PtyChild {
    pub output: mpsc::Receiver<Bytes>,
    pub input: PtyWriter,                                  // ordered, never blocks the caller
    pub exit: oneshot::Receiver<ExitInfo>,
    pub tree: ProcessTree,                                 // kill(Graceful | Hard), descendants()
}

// loom-engine (a concrete claude adapter; a trait is extracted when codex is ported)
pub struct ClaudeEngine { /* settings dir, binary path */ }
impl ClaudeEngine {
    pub fn spawn_spec(&self, req: &SpawnRequest) -> Result<SpawnSpec, EngineError>;
    pub fn read_footer(&self, screen: &Screen) -> Option<PermissionMode>;
    pub fn matches_echo(&self, written: &str, screen: &Screen) -> EchoMatch;
    pub async fn transcript(&self, engine_session_id: &str) -> Result<TranscriptReader, EngineError>;
}

// loom-session
pub struct SessionHandle { /* mpsc::Sender<Command>, watch::Receiver<Snapshot> */ }
impl SessionHandle {
    pub async fn enqueue(&self, m: QueuedMessage) -> Result<(), SessionError>;
    pub async fn stop(&self, how: StopKind) -> Result<(), SessionError>;
    pub async fn attach(&self) -> Result<AttachStream, SessionError>;
    pub fn snapshot(&self) -> Snapshot;                    // watch borrow, no message
    pub async fn deliver_hook(&self, ev: HookEvent) -> Result<(), SessionError>;
}
pub struct SessionRegistry { /* std RwLock<HashMap<SessionId, SessionHandle>>, never held across await */ }

// loom-orchestration
pub struct GateSemaphore { /* sender to the gate actor */ }
impl GateSemaphore {
    pub async fn acquire(&self, d: GateDescriptor) -> Result<GatePermit, GateError>;   // permit releases on Drop
}
impl GatePermit {
    pub fn into_squash_guard(self) -> SquashGuard;          // frees the slot, keeps the repo guard; see 3.5
}

// loom-mcp
pub struct ToolDef { name: &'static str, schema: schemars::Schema, roles: RoleSet, enabled: fn(&Ctx) -> bool,
                     call: fn(Ctx, serde_json::Value) -> BoxFuture<'static, Result<ToolOutput, ToolError>> }
```

`SessionHandle::snapshot` exists so that a REST list of 100 sessions reads 100 `watch` values and sends no messages to any actor.

## 3. Concurrency model

### 3.1 Tasks and threads

| Unit | Kind | Count | Notes |
|---|---|---|---|
| Gateway request handlers | tokio tasks | per request | Never touch SQLite or the filesystem synchronously. |
| Session actor | tokio task | one per live session | Owns that session's `Live` state outright. `select!` over: command channel, PTY output channel, exit signal, hook events, its own timers. |
| PTY reader, writer, waiter | OS threads | up to 3 per session | `portable-pty` I/O is blocking. The reader feeds a bounded channel; the writer owns a queue so writes stay ordered (a `spawn_blocking` per write would not preserve order); the waiter reports exit. The spike already works this way (reader thread answers the ConPTY DSR). |
| DB thread | one OS thread | 1 | Owns the single `rusqlite::Connection`. |
| Gate actor | tokio task | 1 | Owns the gate queue. |
| Scheduler, watchers | tokio tasks | a few, each a loop over one event or interval | Idle, context, rate-limit, crash-recovery and similar watchers each subscribe to `SessionEvent`s or a timer; none polls a table in a loop. |
| Blocking pool | tokio `spawn_blocking` | bounded (section 3.4) | Filesystem and CPU-bound work only. |

### 3.2 The session actor

The TS `SessionService` is a 31K-line class sharing mutable state (TS); the actor replaces it with message passing.

**Phase.** TS tracks session state as a persisted `ProcessState` (`none|starting|live|exited`) and `Resumability` (TS), plus a set of in-memory booleans on `Live` that `drainPending` checks one after another: `alive`, `ready`, `busy`, `stopping`, blocked on a boot dialog, startup mode-cycle in flight, `rateLimited`, human submit awaiting confirmation, `drainHeld`, human draft dirty, `contextExhausted` (TS, `pty/host.ts` `drainPending`). Rust makes illegal combinations unrepresentable:

```rust
enum Phase {
    Booting(BootStage),                 // dialog-blocked, mode-cycle in flight, awaiting SessionStart
    Ready { turn: Turn, holds: Holds }, // Turn::Idle | Turn::Busy
    Stopping(StopKind),
    Exited(ExitInfo),
}
```

`Phase::process_state()` maps to the persisted column, which stays as it is: it is the compatibility contract with existing databases. `Holds` is a small struct of the independent flags that survive: rate-limited, human-submit-awaiting, drain-held, draft-dirty, context-exhausted, and **modal-write-blocked** (a session held on an on-screen modal, TS `pty/host.ts:12497` `modalWriteBlocked`, `@decision 20ff76de`). `Stopping` and `Booting` hold by construction instead of by a flag check.

**Drain is a pure function.** `fn plan_drain(now: Instant, &Ready, &Queue, &DrainConfig) -> DrainPlan`. It takes `now` because two holds are deadlines, not booleans: `humanSubmitHeldUntil` on `Live` and `giveUpHeldUntil` on a queued message (TS `pty/host.ts:3366`, `:2878`); a deadline that has passed no longer holds. `DrainPlan` is `Hold(HoldReason) | Deliver { range, fyi_bundle }`. In TS every early `return` in `drainPending` is a side-effect-free refusal, so the order of the hold checks does not change behaviour and the Rust version collapses them to one `hold_reason()` (TS `pty/host.ts:12767-12800`). `fyi_bundle` expresses held-FYI bundling: queued informational entries that ride along with a real turn (TS `takeHeldFyiFor` and `bundleFyiIntoTurn`, `host.ts:3088`), which the plan has to name or a delivered turn loses them. The coalescing rules (all TS, `drainPending`, amended 2026-08-28 by `eac3464d`):

- An `agent`-kind head coalesces only the leading run from the **same non-null sender, same route and same `proactive` flag**, bounded by `AGENT_COALESCE_MAX_COUNT` (5) and `AGENT_COALESCE_MAX_BYTES` (20,000, counted on the bytes actually written including separators). Both bounds are overridable by the env vars `LOOM_AGENT_COALESCE_MAX_COUNT` and `LOOM_AGENT_COALESCE_MAX_BYTES` (TS `host.ts:1110-1111`; read once at startup, and ported with the same names, since they are among the variables in `crates/loom/tests/env-vars.tsv`). A give-up-tagged entry never joins a run. A null sender never matches another null sender.
- A `warning`-kind head coalesces the leading run of the same route, same kind and same `proactive` flag, unbounded.
- While context is exhausted, exactly one eligible composer entry drains at a time.
- `coalesceAgentMessages: true` (human-only config) restores full coalescing by route (kind and sender ignored) but the `proactive` flag still equalizes (TS `host.ts` `@decision a9e4240f`).
- **Codex has its own drain** (`enqueueStdinCodex`/`drainCodexPending`, TS `host.ts:1939`, `:4059`). It is not planned here: codex is port-later (H02), so `plan_drain` is specified for the claude path only, and extending it to codex is part of that later port.

The planner is the first thing P8 ports and the first place the TS test corpus becomes Rust table tests (bucket B2 in the classification). The actor calls it after every event that can change eligibility: enqueue, Stop hook, UserPromptSubmit, a timer, a hold clearing.

**Event loop discipline.** The actor never awaits anything slow inside `select!`. A DB call is an await on the DB thread's reply; while it is in flight the actor accepts no new events for that session (this is the intended serialization) but other sessions are unaffected. Where a session needs a slow external call (git, file write) it spawns a child task that reports back with a `Command`, so the actor's loop stays short.

**Ordering and backpressure.**
- Commands reach the actor over a bounded `mpsc` (capacity 256) and are processed in arrival order. Callers of commands `await` the send, so a stalled actor back-pressures its callers, not memory.
- **Hook ingress never waits for processing.** The TS relay `await`s a `fetch` with no timeout (TS `assets/hook-relay.mjs`, read in full: `await fetch(...).catch(() => {})`, then `process.exit(0)`), and Claude Code runs the relay as a child of each hook, so a handler that waits on a stalled actor would stall the CLI once per hook. So `POST /internal/hook` verifies the token, then enqueues with `try_send` on a separate bounded hook queue and returns `{ok:true}` at once. On overflow the policy is: drop the oldest non-lifecycle hook (tool-use and similar) first, never a state-bearing hook (SessionStart, UserPromptSubmit, Stop, StopFailure, SubagentStart, SubagentStop; the classification of every `deliverHook` case is in `docs/cutover-notes.md`), and count and log every drop; each session has its own share of the queue (256 entries, 8 MiB), so overflow lands on the session that floods, and only when a session's own share holds nothing droppable is its never-dropped hook refused and that session marked unhealthy, so its actor is asked to reconcile from the transcript, which is the TS reconcile path's job (inferred, risk 12). A `PreToolUse` of a watched tool (TS `WATCHED_TOOLS`, the write and action tools) is never dropped either: dropping one of two concurrent hooks for the same tool would turn an honest "ambiguous" attribution into a confident wrong one. When the byte budget binds, the session holding the most bytes pays (the most entries when the count binds), and nothing is evicted unless the planned evictions can make room: a newcomer that no eviction can fit, including one anywhere in a queue with nothing droppable, is dropped, or refused (its session marked unhealthy) when it is never-dropped, and costs nobody else a hook. Residual: never-dropped hooks only have to fill the GLOBAL count (1024) or bytes (32 MiB) for the queue to refuse further never-dropped hooks, and no session needs to be at its quota to do it: A, B and C at 256 and D at 255 never-dropped hooks hold 1023 of 1024 slots with nobody at quota, D's next hook takes the last one, and from then on a fifth session's never-dropped hook is refused (and its droppable ones dropped) because nothing in the queue is droppable. The consumer's hand-off is synchronous (a `try_send` into the session's own inbox). **P8-5 requirement:** queued hooks break TS's happens-before (a `PreToolUse` or `SubagentStart` was applied inline before its MCP call), so before the MCP path attributes a tool call it must wait until that session's already-queued hooks have been handed off and applied (a per-session applied-up-to barrier), and never read a half-drained queue; the owner is the P8-5 hook-ingress card (`docs/cutover-notes.md`, fix round 1). The `loom hook` subcommand has its own connect-and-total timeout (2 s), writes nothing on failure, and **always exits 0**, as the TS relay does ("so a relay failure never blocks the CLI").
- Every command carries a `oneshot` reply and the actor always sends it, including on error and on shutdown; a dropped sender surfaces to the caller as `SessionError::ActorGone`, never a hang.
- Output fan-out to terminal viewers uses a `broadcast` with a lag policy: a slow viewer is dropped with a close frame, never allowed to slow the actor (TS has `gateway/slow-socket.ts`, purpose inferred from its name).

**Timers.** Kickoff delivery waits for ready plus a footer read and settle (a 500 ms to 4 s latency floor in TS, deliberate); the reconcile backstop and the watchdogs are `tokio::time` timers inside the actor. Tests run under a paused clock (`tokio::time::pause`), so these waits are virtual and anchored on events, never a real sleep.

**Panic isolation.** The build keeps `panic = "unwind"`. The registry holds each actor's `JoinHandle`; a panic is caught there, the session is marked exited with reason `actor_panicked`, its process tree is killed, the row is persisted, and the daemon stays up.

### 3.3 The DB thread

One OS thread owns one `Connection` (WAL, `busy_timeout`). The public API is closures: `store.call(|conn| ...)` sends a boxed `FnOnce(&mut Connection) -> T` over a bounded channel and awaits a `oneshot`. Repositories are thin typed wrappers over `call`. A transaction is one closure, so no transaction handle ever crosses an await. Each closure runs under `catch_unwind`: a panic fails that one call with `StoreError::Panicked`, rolls back its transaction, and leaves the thread serving the next call, so one bad query does not take the database away from every session.

**Porting rule: a TS synchronous sequence is ONE closure.** TS runs every synchronous better-sqlite3 read, check and write sequence to completion on one event loop, so no other code can run between the check and the write. That atomicity is invisible in the TS source and is relied on everywhere (check-then-claim, read-modify-write, counter bumps, "is there already a row, if not insert"). In Rust two awaited `store.call`s from different actors can interleave. Every such sequence is ported as a single `store.call` closure, or one transaction inside it, never as two awaited calls with logic between them. A reviewer checks every repository method for this, and a method that needs a decision between the read and the write takes the decision as a pure function inside the closure. The read-only P2(b) slice cannot test this (risk 4).

`db-backup` (TS `orchestration/db-backup.ts`) opens its own second connection to the file and uses the online backup API (`conn.backup(dest)`, safe on a live WAL database). It stays a second, read-only connection on its own blocking task in `loom-store`, outside the DB thread, so a backup never queues behind or blocks the daemon's calls; it is the one place a second connection exists from day one.

Why one thread and not a writer plus a read pool (the plan's §5.1 sketch): TS runs one synchronous better-sqlite3 connection (TS), so a single connection reproduces its read-your-writes and locking behaviour exactly, which matters for byte-parity on a copy of a real DB. It is also the simplest thing that fixes the real problem, which is not SQLite speed but that SQLite calls block the event loop (plan §3.1). A call here blocks only the DB thread. The thread records queue depth and per-call latency and logs any call over 50 ms. If the baselines (card `2d018470`) or the slice show queueing, a read-only connection pool is added behind the same `Store::read` method, inside `loom-store`, with no caller changes. That upgrade is not built now (YAGNI).

Boot runs the migrations on this thread before the gateway binds. The TS migrations are idempotent functions that add missing columns and tables, not a `user_version` ladder (TS `db.ts`, e.g. `migrateTasks()`), so the Rust boot must reach the same end state from any earlier shape, and is a no-op on a current database.

### 3.4 Blocking-pool policy

| Work | Where | Rule |
|---|---|---|
| SQLite | DB thread only | Never `spawn_blocking`: it is unordered and would open more connections. |
| Small file reads/writes in a request or actor | `tokio::fs` | Bounded size. |
| Tree walks, directory removal, vault or lint scans, `node_modules` reclaim, large reads | `spawn_blocking` through an `FsBudget` (a semaphore of 8) with a wall-clock timeout | The runtime is built with `max_blocking_threads = 64`. A timed-out job is abandoned and logged. |
| Child processes (`git`, install, gate commands) | `tokio::process`, inside containment | Never `std::process::Command` on a runtime thread. Every child is owned by a handle whose `Drop` kills its tree. |
| PTY I/O | the per-session threads in 3.1 | Not the blocking pool. |

A hung Windows filesystem call cannot be cancelled in-process: a `spawn_blocking` thread stuck in `remove_dir_all` is gone for good. TS hit this with `fs.rm` hanging on the libuv threadpool and runs removals in a killable child process (TS `git/worktrees.ts` `killableRemoveDir`). The budget above bounds the damage; if the worktree-removal work in P8 observes a hang, removal moves to a killable child process (risk 8).

### 3.5 Gate admission

The gate semaphore is one actor with `Acquire { descriptor, reply }`, `Release`, `Cancel`, `Snapshot`. A permit is an RAII `GatePermit` whose `Drop` sends `Release`, so a cancelled or panicked holder releases the slot.

**The permit does not always end where the gate command ends.** A merge descriptor can ask that the repo guard outlive the slot: TS `release(entry, holdRepoGuard)` keeps the repo guard held through the squash that lands the branch, and an external `beginSquash`/`endSquash` pair frees it (TS `gate-semaphore.ts:94-114,164`, `@decision c24dd48a`, `@decision 92e960d1`: `repoPath` serializes same-repo merge gates, and releasing the slot must not be read as the repo being free). In Rust that is a conversion, not a flag: `GatePermit::into_squash_guard()` frees the slot, returns a `SquashGuard` that owns the repo guard, and releases it on `Drop` (or an explicit `end`). It requires the real, stable op id the TS comment demands (the guard is matched by it), so the descriptor carries a non-optional `OpId` for a merge.

**Fairness and the inversion to preserve.** Cross-project fairness caps a project's concurrently admitted slots at `max(1, ceil(cap / 2))`, but only while another project has an admissible waiter; a lone project may use every slot up to `cap` (TS `gate-semaphore.ts:514-531`, `@decision 567b8724`). The cap is keyed on project, never on priority, so while contested a foreign `low` waiter can be granted ahead of an over-quota project's own `high` one, deliberately (TS `gate-semaphore.ts:60-64`: "cross-project fairness IS the point"); within one project `high` always precedes `low`. Both look like bugs and the gate actor's table tests must pin them. The repo-guard-only entries (`RepoGuardOnlyDescriptor`, TS `gate-semaphore.ts:258-272`) are a separate entry type; how they interact with this priority order was not read, and is a risk (14). The capacity is read live from config on every admission decision, never cached (`maxConcurrentGates` is an owner-set, daemon-global setting per project memory, so it may change while the daemon runs). The descriptor, priority (`high|low`), repo-overlap comparison (`normalizeRepoPathForCompare`) and the repo-guard-only entries are ported from TS `orchestration/gate-semaphore.ts`. The merge-gate command itself is opaque to the daemon (a project's `gateCommand`), which is what makes question 1 in section 6 answerable.

### 3.6 Shutdown and cleanup

A `TaskTracker` and a `CancellationToken` tree: daemon, then session, then child operations. Shutdown order: stop accepting connections, cancel gateway tasks, stop sessions gracefully (they stay resumable), drain the DB channel, exit. Every spawned child and temp resource is owned by a guard that cleans up on error and cancel paths as well as success.

## 4. Error model

- **Library crates use `thiserror` enums**, one per crate, matchable by callers. No `anyhow` in a library. The binary and test code may use `anyhow` for context.
- **One classification trait, one edge mapper.** Every crate error implements `Classify { fn kind(&self) -> ErrorKind }` from `loom-contract`, where `ErrorKind` is `Refusal(&'static str) | NotFound | Conflict | Forbidden | Invalid | Fault | Cancelled`. A `Refusal` carries the stable reason code that TS tools and routes already return (the daemon is built around hard refusals with named codes, for example `ungated_landing_check_failed`). `loom-gateway::ApiError` and `loom-mcp::ToolError` are the only two places that turn an `ErrorKind` into a status code, an error body or an MCP `isError` result. The exact bodies are the contract and are pinned by the judge goldens; nothing else formats them.
- **Refusal versus fault.** A refusal is an expected domain outcome (a guarded action declined); it is logged at info and returned. A fault is a bug or an I/O failure; it is logged at error with context, and its client body is generic. A function never returns a fault where TS returns a refusal, or the reverse, without a recorded reason.
- **Panics are bugs.** Section 3.2 contains them per actor and section 3.3 per DB closure. A global panic hook logs through the redaction type below.
- **Trust failures deny.** A parse failure, a missing role or an unknown route is a denial, never a pass-through.
- **Log redaction is a type.** Content-bearing log fields take `Redacted<'_>`, whose `Display` prints length and a hash (the `redactedExcerpt` chokepoint, TS `pty/host.ts`, default-off raw content behind `LOOM_LOG_MESSAGE_CONTENT`). A raw `&str` cannot be passed to a content field, so the census test TS needs (`log-message-content-gate.mjs`) is a compile check.
- **Crates outside App B**, one line each: `thiserror` (error enums), `tracing` and `tracing-subscriber` (structured logs, the standard choice with tokio), `tokio-util` (`CancellationToken`, `TaskTracker`), `bytes` (PTY chunks), `serde_json` (already accepted in the spike), `serde_path_to_error` (the exact path of the first value serde rejects, already a transitive dependency of axum: the stored-config read removes one wrong value at a time in place, with its siblings, and a hand-built wrong-leaf probe dropped valid required siblings), `uuid` (ids), `url` (the WHATWG URL parser: the store migrations mask an alert webhook with the same accept/reject grammar as the TS `new URL`, and hand-parsing diverged on leading whitespace, out-of-range ports and spaces in the host), `unicode-general-category` (the Unicode General Category of a char, no dependencies: the memory full-text tokenizer must match JavaScript's `[\p{L}\p{N}_]`, which excludes combining marks, and `char::is_alphabetic` includes them, which changes MATCH queries and the near-duplicate coverage; the smallest crate that answers the question, where `regex` would pull a regex engine in for one character class), `toml` (xtask only, with `default-features = false` and the `parse`, `std` and `serde` features: the rulebook's xtask scans must read manifests and cargo configs as TOML, because a line scan can be faked by a multi-line string; it is a build tool dependency and never reaches the daemon binary). **Remote listener (card `a1cbff43`), Lead-approved, every one `=`-pinned (the TLS and hyper-util crates in the workspace manifest, the rest in `loom-gateway`'s own):** `rustls` 0.23.47 (default features off; `ring`, `std`, `tls12`: the TLS server for the remote listener; the `ring` provider is passed explicitly so there is no process-wide default and neither `aws-lc-rs`, OpenSSL nor `native-tls` is in the tree, which `cargo tree` on judgebox shows; 0.23.47 rather than the newer 0.23.48 because 0.23.48 deprecates `ring::default_provider()`, the only public way to build that provider, and a `#[allow(deprecated)]` is not an answer to a lint that a pin removes), `tokio-rustls` 0.26.6 (the async handshake), `rustls-pki-types` 1.16.0 (`PemObject`, the PEM reader: no separate PEM crate), `hyper-util` 0.1.21 (`TokioIo` and `TokioTimer`: the listener runs its own accept loop because `axum::serve` offers no handshake deadline, no per-connection IO wrapper and no TLS), `hyper` 1 (`http1` and `server` only, already in the tree through axum) and `http-body` 1 (the body wrappers that end the request and response phases), `tower` 0.5 (`util`: `oneshot` into the router), `socket2` 0.6.5 (already in the tree through tokio: clears `IPV6_V6ONLY` on an IPv6 bind, which `TcpListener::bind` leaves at the OS default, on for Windows, and tokio's `TcpSocket` has no way to set), and, dev only, `rcgen` 0.14.11 (a self-signed certificate for the real-listen tests). `tokio`, `serde` and `reqwest` are the base runtime and client for App B's picks and are listed here only because App B has no row for them.

## 5. Contract generation for the web viewport

The web package stays TypeScript. Its contract with the daemon is REST, WS and the shared types.

### 5.1 What the web uses from `@loom/shared` (TS)

`packages/shared/src` is 8,596 lines: `types.ts` 4,831, `config.ts` 2,682, `protocol.ts` 490, plus cron, presets and profile grants. 107 web files import it. 89 imports are `import type`. The rest are **runtime functions**, not types: `resolveConfig`, `contextWindowForModel`, `contextPercentFor`, `cacheHitRatio`, `describeCron`, `parseCronToBuilder`, `cronFromBuilder`, `presetById`, `presetToDesired`, `profileRoleBindsAsPlainSession`, `slugifyAgentName`, `columnKeyForRole`, `isPermissionLapsed`, `harnessFleetScopeAvailable`, `parseTasklessGuardedPaths` and a few constants. A types-only generator therefore does not replace `@loom/shared`.

### 5.2 Approach

1. **One derive set: `serde` + `schemars`.** `loom-contract` types derive both. `schemars` is already required for MCP tool input schemas (`rmcp` uses it), so REST, WS, hook and MCP shapes share one description. DRY.
2. **Generate the TS types from the JSON Schema** with `json-schema-to-typescript` (a dev-only npm tool the web build already has the runtime for). Not `ts-rs`/`specta`/`typeshare`: a second derive and a second source of truth next to the one MCP needs.
3. **Generated output is committed** as `packages/contract/index.d.ts`, produced by `cargo run -p xtask -- gen-contract`. A check regenerates and fails on `git diff`. The web's own `tsc` (part of `pnpm build`, which is in the gate command) fails when a generated type changes shape under a web call site, so drift breaks the build instead of production.
4. **The judge does not consume the generated schemas.** It must stay independent of the daemon's code or it stops being an oracle (judge README: it imports no daemon code).
5. **Presentation helpers stay in TypeScript** in a small hand-written package (context percent, cron builder state, presets, role/column mapping). They are UI logic with no Rust consumer. The package is cut from `@loom/shared` by deleting what the web does not import.
6. **`resolveConfig` is the one real duplicate.** Three web call sites import it (TS). Until the web can be served resolved values by the daemon, it has two implementations. To contain the drift risk the Rust implementation is canonical and both are tested against one shared table of input and expected-output vectors (`config-resolution.json`, a judge fixture, run by a Rust test and a TS test). Whether the three call sites can instead fetch the resolved value is open (risk 11); if so, the TS copy is deleted.

### 5.3 Wire-shape rules in `loom-contract`

These are the porting traps named in the brief, fixed once in the contract crate rather than per route:

- **Absent versus null.** Three field kinds, each with one attribute pair: absent-allowed (`#[serde(default, skip_serializing_if = "Option::is_none")]`), nullable (`Option<T>` serialized as `null`), absent-or-null (`Maybe<T>`, a three-state type). Which a field is comes from the TS type and the goldens, never from convenience.
- **Numbers.** Integral values serialize as `42`, never `42.0`. Integer fields are `i64`/`u64`; a float field that JS would print as an integer goes through `JsNumber`, whose `Serialize` emits the integer form when the value is integral.
- **Key order** follows struct field order and must equal TS's: the judge's normalizer keeps key order, so every golden and the raw slice comparison fail on a reordered response.
- **Trust tiers, by type.** TS has at least three caller tiers, and a two-state human-or-agent witness would model it wrongly:
  1. **Human**: REST callers presenting the loopback secret or a session credential (project config including the human-only keys, `gateCommand`, git writers, `/internal/*`).
  2. **Elevated**: the Platform Lead, an agent session whose surface carries `git_checkout`, `git_commit`, `git_push`, `vault_write` and an elevated `project_configure` that still rejects the human-only keys (`HUMAN_ONLY_PROJECT_CONFIG_KEYS`, TS `mcp/platform.ts`, per TS CLAUDE.md "Vault + git writes" and "Default harness").
  3. **Agent**: every other MCP session, including a manager's `project_checkout_branch` (a server-scoped, own-project operation, TS CLAUDE.md `@decision 2a6a292a`) and a worker's surface.

  The witnesses are three zero-sized types in a tiny L0 crate `loom-authz` (so `loom-store`, `loom-git` and the services can name them): `Human`, `Elevated`, `Agent`, with private fields, no `Default`, no `Clone` for `Human`. A service function takes the **weakest** witness that is allowed, through a sealed trait: `Human: Authorizes<Elevated> + Authorizes<Agent>` and `Elevated: Authorizes<Agent>`, so a human may call anything an elevated or agent caller may, never the reverse. A human-only operation takes `&Human`. A config write is split by type, not by a runtime key check: `ProjectConfigPatch` has an agent-safe variant that cannot represent the human-only keys, parsed from agent input by a function that returns a refusal on an unknown or human-only key, and a full variant that only a `&Human` caller can build.

  **No backdoor constructor.** There is no `pub fn new` that any crate can call. Each witness is minted by a constructor behind its own cargo feature (`mint-human`, `mint-elevated`, `mint-agent`); `cargo xtask ci` fails unless `mint-human` is enabled only by `loom-gateway`'s REST tier and `mint-elevated`/`mint-agent` only by `loom-mcp`'s router after its role check, whether the feature is enabled on the dependency or from the crate's own `[features]`. Because cargo unifies features across a workspace build, a crate that merely inherits a feature a sibling enabled would still compile, so the same command also scans every other crate's source for a `mint` call or import, compiles each crate that names `loom-authz` alone (`cargo check -p`), and builds a fixture crate that must fail with E0599 on `mint` when no feature is on. `cargo xtask ci` is run by each P8 card's DoD and its reviewer; wiring it into the merge gate or CI is pending an owner decision. Tests mint through a `testing` feature, allowed only from a dev-dependency and only in a crate's `tests/` directory. A human-only operation exposed as an MCP tool is then a compile error, not a name sweep over registered tools (TS `event-trigger-mcp-absence.mjs`, `task-delete.mjs`, `peer-message.mjs` and others). Whether the types stay readable across real handlers is untested (risk 6).
- **Declared route tiers, default deny.** `route(Tier, method, path, handler)` is the only registration helper, so a route cannot exist without a tier (TS: the default-deny trust-tier hook, `gateway/server.ts`). The tiers are `Human`, `Public`, and `LoopbackHookToken`.
- **`POST /internal/hook` is not unauthenticated, and its exemption is narrow.** In TS it is **loopback-only** (a non-loopback caller gets `403 forbidden`) and requires a **per-session hook token** that must match the target session's own token, checked by `verifyHookToken`; a missing or mismatched token is rejected with `403`, a warning that names the session and **never logs the presented token** (TS `gateway/server.ts:3544-3555`). It is exempt **only** from the loopback-secret bearer guard, because the relay is a short-lived child of the vendor CLI invoked on every hook with no way to hold that secret (TS `server.ts:3535-3540`). `@decision a2407ed4` is **KEEP** and is carried over as: never extend the loopback-secret bearer guard to this route (it is high-frequency and not human-driven, so gating it wrongly breaks every spawn); the per-session token is what closes the forge-against-any-session gap the exclusion would otherwise leave. The record's own warning is carried over too, and must not be softened in the Rust docs: **this is not "hooks are now authenticated" and does not achieve isolation**: a co-resident caller that reads the target session's own settings file can extract the token, a ceiling inherited from `93249b52`. A request with no `sessionId` or no `hook` body returns `{ok:true}` without delivering anything, as TS does. The `Tier::LoopbackHookToken` handler therefore does three things in order: loopback check, constant-time token compare against the session's token, then enqueue (section 3.2, "Hook ingress never waits for processing"). The `loom hook relay` argv that carries the token is pinned in 6.4.

## 6. The four CONDITIONAL questions

For each: the recommendation, the reasoning, what would change it, and the effect on the CONDITIONAL rows in the triage. `d449581b` can be decided from this section.

### 6.1 Gate retry: two retries, two different answers, one owner decision

**This is a feature-prune decision, so it goes to the owner as one.** The feature inventory row O04 (merge gate) is marked **port** and names both "gate retry" and "single-file retry" in its description (`Design/Loom Feature Inventory (v0.32.0)`, row O04). The owner's rule is that pruning is per feature and owner-approved, so neither retry is dropped by this document; this section gives a recommendation for each and lists exactly what changes if the owner agrees. TS has two distinct retries and they must not be decided together.

#### 6.1.1 The single-file test retry (output scraping): recommend prune

The 8 CONDITIONAL rows (`0e5b2045`, `11737292`, `2a79a74c`, `2f0b2e57`, `6c84b87b`, `55cba5c5`, `7ad12202`, `afc89cd5`) all belong to this retry. If the owner approves the prune they become OBSOLETE; if not, UPDATE.

**What TS does.** After a failed gate step the daemon scans the step's output as it streams for a per-file failure line in `test-daemon.mjs`'s own wrapper format (`FAIL  <name>  (exit N)`, unindented), checks the named file exists under `packages/daemon/test/`, re-runs that one file (or up to `MULTI_FILE_RETRY_MAX` files), and on a pass records a "WEAKER PASS" (TS `orchestration/gate-runner.ts:183-197,328-371,528-546` `identifyRetriableTestFiles`; records `6c84b87b`, `11737292`, `2a79a74c`). Most of the eight records are guards that stop the scraper being fooled by that format (a `PASS` line, an indented echo, a mocked verdict, a harness early exit).

**Reasoning for prune.**
1. **It is coupled to one project's test runner.** The daemon cannot re-run "one file" of an arbitrary `gateCommand`; the TS code works only because Loom's own runner prints a known line and the repo has a known layout. The Rust repo's gate is `pnpm install --frozen-lockfile && pnpm build && node judge/run.mjs`, whose output is not that format. SRP: output parsing belongs to the runner, not the orchestrator.
2. **The measured benefit comes from a corpus that is not ported.** The retry rescued 120 of 158 retries (75.9%) between 2026-08 and 2026-09, and 26 of 29 (89.7%) for files killed at their per-file ceiling (TS `docs/decisions/afc89cd5-*.md`, 137 ops from `orchestration_events`). That is the flakiness of ~2,000 timing-sensitive real-spawn `.mjs` files. The port replaces that corpus with the judge (hermetic, event-anchored by rule) and Rust unit tests (deterministic under a paused clock).
3. **A retried pass is a weaker signal reported as a pass.** If a project wants retry it belongs in the project's command (`cargo nextest --retries`, or a flag in the judge runner), where the flake stays visible to the people who should fix it. Revisit only if the judge shows a flake rate that wastes merges; the generic form then is a `gate.retryCommand` config key naming a command, never output scraping.

**What changes on the wire and in the UI if the owner approves the prune** (every item is a contract change to record in the cutover notes):
- MCP `gate_status`: the `gateDetail` fields `failingTest`, `failingTestCount` and `failingTestReason` (TS `mcp/orchestration.ts:398-401` text, `sessions/service.ts:669,1340,1449`, `db.ts:2969-2976`). `failingTest` is also the failure diagnosis a manager reads to tell a real failure from a teardown flake (`@decision 4b8f2b6e`, `GateRejectionDetail`), and it is a floor unless `failingTestCount` is exactly 1. **Pruning the scraper removes the diagnosis too, not just the retry.** Recommendation: keep the *diagnosis* if wanted as a separate, smaller decision (a generic "last failing-looking line" extractor is not the same thing as the retry gate and does not need the runner-specific wrapper-line anchoring); otherwise the fields are removed, and `gateDetail` keeps `phase`, `failedStep`, `exitCode`, `signal`, `timedOut` and `outputTail`.
- Gate history (`gate_history` MCP tool and `GET /api/gates/history`): the `build_gate` and `build_gate_single_file_retry` events and their `retriedFile`, `retryPassed`, `retryDeclineReason`, `priorFailingTest` fields (TS `mcp/orchestration.ts:607,725,746`; `db.ts:~2969` and the event writers near `db.ts:12786-12939`). Existing rows stay readable (the store keeps the columns; Rust does not write them).
- Web Gates page: the `failingTest` cell and its tooltip (TS `web/src/pages/Gates.tsx:912-914`).
- Merge nudges: the "WEAKER PASS" warning and the "RESCUED, THEN REJECTED" warning (`formatWeakerPassWarning`, `formatRetryAlsoFailedWarning`, `formatRetryRescuedButGateRejectedWarning`, imported at TS `sessions/service.ts:96`; the single-file ones go, the transient-kill one in 6.1.2 stays).
- Doctrine: any manager or worker skill text that teaches reading `failingTest` or the WEAKER PASS text (not searched; inferred, risk 9).
- The judge has no scenario for any of these today (a grep of `judge/scenarios` for `gate` and `failingTest` finds only the idle `GET /api/gates/active` and orchestration-status scenarios in `rest.mjs`), so removing them breaks no existing parity check.

#### 6.1.2 The transient-kill whole-gate auto-retry (`bcba83a1`): recommend keep

**What TS does.** `classifyGateFailure` (TS `orchestration/gate-runner.ts:1152`) labels a failed gate `genuine`, `timeout` or `kill` from the step's own exit status, signal and bounds, with no output parsing. On a transient kill (an OOM or external SIGKILL) the merge gate re-runs the whole gate once after a settle delay, unless a prior auto-extend was already spent and the retry is futile (`@decision 73a847f5`), and the pass is made visible on the merge-done nudge (`@decision 39da2570`). It is project-agnostic and owner-configurable: `orchestration.gateRetry { enabled: true, settleMs: 5000 }` (TS `shared/src/config.ts:534-541` `GateRetryConfig`; resolved fresh per gate at `gate-runner.ts:1114-1117`, with `LOOM_GATE_RETRY_ENABLED` and `LOOM_GATE_RETRY_SETTLE_MS` env overrides still honoured), merged as a deep group on the platform config route (`gateway/server.ts:6046`) and edited on the Settings page (`web/src/pages/Settings.tsx:1589-1595`).

**Reasoning for keep.** (1) It does not depend on any runner's output, so the objection to 6.1.1 does not apply. (2) The failure it handles is a property of the host, not of Loom's tests: a Rust gate (cargo build and link) is at least as exposed to memory-pressure kills as the TS one. (3) It is one classification function over exit data plus one re-run, small enough to port as a pure function with a table test. (4) Pruning it would remove an owner-visible setting and a Settings control for no simplification elsewhere.

**Cutover handling of existing config.** The `gateRetry` key keeps its name, shape and defaults, so an existing `LOOM_HOME` carries over with no migration. `enabled` and `settleMs` stay in `PlatformConfigOverride` and the project override, the deep-merge group stays, and the Settings page is unchanged. If the owner prunes it anyway: the stored `gateRetry` values are left in place and ignored (the Rust daemon does not delete data it no longer reads), the Settings control is removed, and the env vars are listed as removed.

**Checks before this is final (risk 9).** Whether any agent doctrine or judge scenario depends on `failingTest`; and whether the transient-kill path's nudge wording is pinned anywhere.

### 6.2 Job Object launcher: no separate exe; create job objects in-process

**Recommendation: no.** `0ec6fb57` becomes OBSOLETE.

**What TS does.** `git/bounded.ts` routes every Windows canonical git call through `win-job-launcher.exe`, a C# exe built by `csc.exe`, because Node cannot create a Job Object without an add-on and libuv's own job sets `SILENT_BREAKAWAY_OK` (TS `1718416d`). The deploy builds it as a non-fatal third step (`0ec6fb57`) because a failed compile only means falling back to the older `taskkill` path. Session PTYs have no job object at all (TS CLAUDE.md).

**Reasoning.**
1. The exe exists only because of the host language. In Rust the same job is a few `windows-sys` calls or `process-wrap`'s `JobObject` wrapper (App B row 7). A separate exe would keep a second compiler, a deploy step, a fallback path and a "SKIP when not built" test class for no gain.
2. The non-fatal-deploy rule in `0ec6fb57` protects a fleet from an optional build step failing. With no step there is nothing to protect.
3. **Git calls:** the intended shape is create-suspended, assign to the job, then resume, so no grandchild exists before containment, with kill-on-job-close plus the `Drop` of the handle for cleanup on error and cancel. **That `process-wrap` does this is only partly verified.** Its `JobObject` source (`src/tokio/job_object.rs`, read on 2026-11-13 through a summarising fetch, not line by line) shows `command.creation_flags(policy.flags.0)` in `pre_spawn`, a `resume_threads(handle)` call guarded by `policy.resume_after_assignment` in `wrap_child`, and a `kill_on_drop` argument derived from the presence of a `KillOnDrop` wrapper; it does not show where `CREATE_SUSPENDED` is added or where `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` is set (both live in helpers that were not in the fetched text). Treat suspended-assign-resume and kill-on-close as **(inferred)** until P2(b) or the pty follow-up reads those helpers or runs a fast-forking child through it (risk 5). If it does not hold, `loom-git` and `loom-pty` call `windows-sys` directly, which is the same few calls the C# launcher makes. On POSIX use a process group (`ProcessGroup`) and kill the group.
4. **Sessions** get a job object for the first time (plan §3.1), set in `loom-pty` so every spawn path inherits it. The open point is the ConPTY child: `portable-pty` creates the child itself, so assigning it to a job after spawn leaves a window where a fast grandchild escapes (the same snapshot-to-kill gap the spike recorded, finding 3). `PROC_THREAD_ATTRIBUTE_JOB_LIST` in the process attribute list would start the child inside the job; whether `portable-pty` exposes it, or whether `loom-pty` needs its own thin ConPTY creation on `windows-sys` (as the plan's R2 anticipated), is unknown and is the first thing to settle for the pty crate (risk 5).
5. **A behaviour change, stated:** with `KILL_ON_JOB_CLOSE`, a daemon crash kills every session's descendants. Today (TS) a crash leaves orphaned descendants that boot reconcile later sweeps. Killing them on crash is the safer default and matches "sessions are resumable, never orphaned", but it must be listed in the cutover notes. The POSIX equivalent (`PR_SET_PDEATHSIG` or a pgid kill from a supervisor) is weaker and is not promised.
6. **Backstop kept, narrowed:** on POSIX `loom-pty` remembers the descendants it saw below the root (by `/proc` start time in clock ticks, never whole seconds) and kills those that left the group after the group kill; it is a backstop for a `setsid` child, not the primary mechanism. On Windows the job IS the sweep: `TerminateJobObject` takes everything, and survivors are the job's own member list after the stop, so no process is ever matched by pid or by a parent-pid walk (that walk once listed an unrelated OneDrive service as a descendant).
7. If Windows needs a bundled `OpenConsole.exe` and `conpty.dll` (Zed does, App B row 1) that is a packaged asset in the release artifact, never built at deploy, so `0ec6fb57`'s rule still does not apply. The spike did not need it on its host.

**What would change it:** a measured ConPTY case where in-process job assignment cannot contain a descendant that an out-of-process launcher could. None is known.

#### 6.2.1 Risk 5 settled (card `42b82bf0`): `loom-pty` creates its own ConPTY child on `windows-sys`

**Answer.** Neither crate can start a ConPTY child inside a job, so `loom-pty` does its own thin ConPTY creation (`CreatePseudoConsole` + `CreateProcessW` with an attribute list), and **both** start-inside-the-job shapes were proven. `process-wrap`'s own helpers do suspend-assign-resume correctly, but only for a `std`/`tokio` `Command`, which cannot carry a ConPTY.

**Sources read line by line** (cargo registry copies, not a summary):
- `portable-pty` 0.9.0 `src/win/psuedocon.rs:113-174`, `procthreadattr.rs:1-72`, `mod.rs:20-122`, `conpty.rs:111-116`: `spawn_command` hard-codes `EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT`, an attribute list of capacity 1 holding only `PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE`, no `CREATE_SUSPENDED`, no job attribute, and no parameter or trait hook to add any. The module that holds `PsuedoCon` is private. The only job route is `Child::as_raw_handle()` after the child is running, i.e. assign-after (the race below).
- `process-wrap` 11.0.0 `src/std/job_object.rs:81-139` and `src/windows.rs:58-330`: `pre_spawn` sets `CREATE_SUSPENDED` through `std::os::windows::process::CommandExt::creation_flags`; `wrap_child` takes the child's process handle, `make_job_object` (completion port, optional `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, then `AssignProcessToJobObject`), then `resume_threads` walks a Toolhelp thread snapshot and `ResumeThread`s the child's suspended threads. This **confirms** the inferred suspend-assign-resume and kill-on-close of 6.2 item 3, and `start_kill` is `TerminateJobObject`. It operates on a `std`/`tokio` `Command` only; stable `std` has no way to put the pseudoconsole attribute on a `Command` (the raw attribute API is unstable), so it cannot create a ConPTY child.

**Proof** (`spikes/pty-job`, run on Windows 11 10.0.26300, free memory 3,136,728 KB and 3,075,856 KB before the two runs, gate 2,621,440 KB; logs in `spikes/pty-job/results/`). The child is a fast forker: it spawns 3 grandchildren immediately and each of those recurses to depth 3 (40 processes per cycle). Each cycle kills after a delay of 0, 25, 75 or 150 ms, alternating `TerminateJobObject` and closing the last job handle (`KILL_ON_JOB_CLOSE`), then counts survivors from the OS process table by a per-cycle unique argv marker, not from the job's own bookkeeping.

| Shape | Cycles | Grandchildren seen before kill | Cycles with survivors | Survivors |
|---|---|---|---|---|
| `portable-pty` spawn, assign after (natural window) | 60 | 1390 | 0 | 0 |
| same, **100 ms injected** between spawn and assign (positive control) | 60 | 2400 | **60** | **2314** |
| own ConPTY + `PROC_THREAD_ATTRIBUTE_JOB_LIST` | 60 | 1473 | 0 | **0** |
| own ConPTY + `CREATE_SUSPENDED`, assign, resume | 60 | 1449 | 0 | **0** |
| same, 100 ms injected between create and assign | 60 | 1355 | 0 | **0** |
| no job, kill only the root (instrument control) | 60 | 1418 | 59 | 2119 |
| rerun inside an outer job with `BREAKAWAY_OK \| SILENT_BREAKAWAY_OK`: assign after, 100 ms | 50 | 2000 | 50 | 1950 |
| same outer job: JOB_LIST / suspended | 50 / 50 | 1205 / 1291 | 0 / 0 | 0 / 0 |

**Reading it.** The race is real but narrow: the natural `portable-pty` window lost no grandchild in 60 cycles, and a 100 ms gap lost one in every cycle, so assign-after is unsafe by construction, not by frequency. Both start-inside shapes held at zero, including under the widened window. Windows 11 nests jobs, so a daemon already inside a `SILENT_BREAKAWAY_OK` job (the libuv shape of TS `1718416d`) is no obstacle: a Rust parent adds no job of its own, and an explicit assignment or job list to our own job works under such an outer job (last two rows).
**Recommended shape.** `loom-pty` owns the ConPTY creation: one job per session created before the child, `PROC_THREAD_ATTRIBUTE_JOB_LIST` as the only path, `KILL_ON_JOB_CLOSE` plus `TerminateJobObject` for hard kill. There is no suspended-assign fallback: the job list exists from Windows 10 1507 and `CreatePseudoConsole` needs 1809 or later, so a host that can create a pseudoconsole always has the list, and a `CreateProcessW` failure stays a failed spawn. The suspended shape above is kept as evidence only (it was proven to contain equally well). The DSR reply (`ESC[6n` → `ESC[1;1R`) is a precondition for any child to run under ConPTY, in the spike and in this proof: without it the root starts but never reaches its `main` (observed while building the control).

**Cutover note (behaviour change).** `loom-pty` owns natural-exit teardown (TS `621ef252` reaped at the exit chokepoint): when the root exits on its own, the tree takes down whatever it left (POSIX: `killpg` while the zombie root still holds the group id, then the reap at drop; Windows: `TerminateJobObject`). A root's exit code is its own, or `KILLED_EXIT_CODE` when the containment killed it (Windows `TerminateJobObject` code, POSIX 128 + SIGKILL; a POSIX signal death now reads 128 + signal where the first cut read 1). A graceful stop sends Ctrl-C at 0 and 600 ms, again at 2000 and 2600 ms, and kills at 6000 ms from the start (TS rule `316d0ecc`). With `KILL_ON_JOB_CLOSE`, a daemon crash kills every session's descendants on Windows; the build proves it by hard-killing a process that owns a live session and counting zero survivors, with the grandchildren started without a console so that only the job can reach them. Whether the TS daemon's `claude` engines outlive a daemon exit on Windows today is the open baseline question on card `8deeba44` (primary), not settled here. On POSIX nothing is promised: the pty hangs up on its own when the daemon dies, but a descendant that ignores `SIGHUP` or leaves its session survives.

**Named limits of the natural-exit teardown (not a general backstop).** (1) POSIX: it takes the process group plus the descendants a `members()` call saw during the session's life (a kill makes that call; the natural-exit waiter does not). A `setsid` escapee that no call saw survives a natural exit; no periodic member snapshot is made, by decision. (2) POSIX: if waiting on the root fails for any reason other than an interrupt (e.g. `ECHILD`), the zombie is not held, so its pid and group may belong to a stranger: nothing is signalled, the failure is logged and survivors read `None`. (3) Windows: the fixture-only `SetConsoleCtrlHandler(NULL, FALSE)` means a cooperative cooked-mode child of a daemon that inherited the Ignore-Ctrl-C flag drops Ctrl-C (a raw-mode `claude` reads `0x03` as input and is unaffected). The spawn flags equal node-pty's, so this is not a regression; **cutover item:** decide the production console-mode policy for the daemon before the session layer ships (the Lead files the card). (4) A `ProcessTree` holds the zombie root (POSIX) or the job, pseudoconsole and process handle (Windows) until dropped, so the session layer must drop it once the session has exited; TS kept `Live` entries forever.

**Not covered by the proof above.** Windows only, one host and one build; 40 processes per cycle, not an unbounded fork rate; the survivors count sees processes carrying the marker in argv; Windows 10 builds older than 11 and ConPTY via a bundled `conpty.dll` were not run. The build's own tests (`crates/loom-pty/tests`) later added the real parent-crash case and a per-session console-helper count.

### 6.3 Build identity: compile the daemon's into the binary; the web keeps a stamp file

**Recommendation: the daemon's own commit sha is compiled into the binary by `build.rs`; the web bundle keeps a build stamp file read at runtime; the build clock goes.** `c1072385` becomes OBSOLETE. `119fd301` becomes **UPDATE, not OBSOLETE**: its rule ("the baked file lives only inside a build output dir, never where a from-source run can reach it") survives for the web half, because the web bundle is still a vite build whose identity cannot be compiled into the Rust binary (the Rust and web builds can come from different commits).

**What TS does.** `readBuildInfo` reads `<dist>/build-info.json` (written by a build script) and returns `{sha, dirty}` (`119fd301`). The build clock (`c1072385`) is the newest mtime over `dist/`, used to count commits behind by committer date, which that record itself calls a date heuristic that can be wrong in both directions. `/api/version` returns only `{ version }` (TS `gateway/server.ts:1136`); identity is served by **`GET /api/deploy-status`** (`server.ts:1144`) and the MCP tool **`served_status`**, which share one composition, `buildServedStatus` (`served-status.ts`, card `f26339d7`: byte-identical payloads on purpose, so the signal is readable from outside an agent session), and by **`GET /api/web-bundle`** (`server.ts:1152`).

**Field by field, `DeployStalenessResult` (TS `deploy-staleness.ts:101-175`):**

| Field | Rust |
|---|---|
| `available`, `reason`, `reasonKind` | stay |
| `processStartedAt` | stays |
| `mainlineHeadSha`, `mainlineHeadDate` | stay |
| `distBuiltSha` | stays, renamed in meaning only: the sha compiled into the **running** binary (no `dist` exists). The wire name is kept so `served_status` and `/api/deploy-status` consumers do not change. |
| `distBuiltDirty` | goes (always `null`): no dirty flag is compiled in (below). Kept as a nullable field for one release if a consumer reads it. |
| `distBuiltAt`, `runningCodeBuiltAt` | go: they are the build clock. |
| `distAheadOfProcess` ("the build on disk is newer than the running process, so a restart is pending") | stays as a concept, by a different mechanism: the on-disk executable's modification time against `processStartedAt`. This is a plain file stat for a purpose mtime is right for (was the file replaced since this process started), not a build identity. How a deploy replaces a running `loom.exe` on Windows (a running exe cannot be overwritten) is a deploy design question and a risk (15). |
| `commitsBehind`, `stale` | stay, computed by **ancestry** (`git merge-base --is-ancestor` and `git rev-list --count <sha>..<mainline>`) instead of by committer date, which removes the known-and-accepted date heuristic of `c1072385`. |
| `webDistBuiltAt`, `webCommitsBehind`, `webStale` | stay, fed by the web build stamp (below) instead of a dist mtime scan. `webDistBuiltAt` is read from the stamp. |

**`GET /api/web-bundle` does not change.** It reads the module-script filename out of `index.html` on every call, never cached, never derived from a directory listing (TS `served-status.ts:195-226`, `@decision e98bf784`, KEEP). It is what the open-tab "new build" banner compares, and a tab can observe only what `index.html` names. If the Rust binary embeds `web/dist`, the same read applies to the embedded `index.html`; the rule is unchanged.

**The web stamp.** The TS-side web build (a `pnpm build` step, already in the gate command) writes `web/dist/build-info.json {sha}` as the daemon build script does today. The daemon reads it from the web dist directory at runtime, only from there and never by walking up the tree (`119fd301`'s three `Do not`s apply verbatim to this half).

**Reasoning for the daemon half.**
1. There is no separate build output to read. The binary is the artifact, so the identity is part of it and cannot be separated from the code it describes. The mtime clock exists because tsc builds are incremental and `dist/index.js` mtime is meaningless (`c1072385`); that problem does not exist.
2. **The hazard `119fd301` guards carries over, restated for Cargo:** `build.rs` runs only when cargo thinks its inputs changed, so after a commit with no source change an incremental build can report the old sha, "present, well-formed, and WRONG". In a git worktree `.git` is a file, so the script resolves the real paths with `git rev-parse --git-path HEAD` and emits `cargo:rerun-if-changed` for that file, for the ref file it names, **and for `packed-refs`** (a ref that has been packed has no loose file to watch, and `git gc` or a clone leaves exactly that state). A dirty flag cannot be tracked by `rerun-if-changed` (any edit changes it), so none is compiled in (YAGNI) until a consumer needs one.
3. **Replacement guard (a judge scenario, not a comment):** build, make an empty commit, rebuild without touching source, and assert the reported sha equals `git rev-parse HEAD`; repeat after `git pack-refs --all`. The vertical slice in P2(b) can run this (risk 10).

### 6.4 Anchor-lint asset: reimplement in Rust, ship as a `loom hook` subcommand

**Recommendation: no, do not ship the existing `.mjs`. Reimplement it in Rust.** `01e09f28`, `03fbb126`, `04d9f322` and `0c474dda` become UPDATE (their rules, measurements and `Do not` lists survive; the mechanism is rewritten).

**What TS ships.** `assets/comment-anchor-lint.mjs` (a PostToolUse hook and a CLI scan, gated on the `docLint` config key) and `assets/decision-records.mjs` (667 lines, the PostToolUse hook that injects a record's guard extract), alongside `hook-relay.mjs` (24 lines) and `vault-lint.mjs` (142 lines) (TS `packages/daemon/assets`). The owner has kept V05 vault-lint and V06 comment-anchor-lint (plan, owner decisions).

**Reasoning.**
1. **DRY.** The anchor grammar already exists in more copies than one language can hold. In TS it is: `assets/comment-anchor-lint.mjs` (1,907 lines), `assets/decision-records.mjs` (667), the daemon's `decisions_for` tool, and a **third consumer in the daemon itself**, `git/unanchored-comment-blocks.ts`, which imports the packaged lint module to produce the advisory about long unanchored comment blocks in a branch diff; plus `assets/git-resolve.mjs`, a deliberate third copy of the daemon's absolute-git-path resolution, kept because assets cannot import the daemon (TS `assets/git-resolve.mjs` header, card `61d0c029`). A TS test (`anchor-re-parity.mjs`) exists only to keep the copies in step. In Rust one `anchors` module (in `loom-vault`) serves the lint, the record hook, `decisions_for` and the unanchored-blocks advisory, and the git-path resolution is `loom-git`'s own function called by the `hook` subcommand: three copies become one.
2. **The guard on the third consumer carries over as KEEP:** `@decision 9d0c004e`, never import a **worktree's own copy** of the lint: untrusted branch content can hang `import()` past the diff's timeout or freeze the event loop (TS `git/unanchored-comment-blocks.ts:95-99`). In Rust the advisory calls the daemon's own compiled `anchors` module, so there is nothing to import from a worktree; the rule's content (never execute or load lint code out of an untrusted worktree) is preserved by construction and pinned by a test that a branch carrying its own copy of a lint script does not affect the advisory. The record's other two `Do not`s also stay: keep its asset-contract test (`test/unanchored-comment-blocks-asset-contract.mjs`, the only thing that makes a silent export rename visible) or an equivalent, and never route the scoped patch fetch through `diffBranch`'s own `files` or `pathGlob` option, which re-derives a fresh diffstat and reintroduces the rename bug the record explains.
3. **It removes Node from the hook path, but not from every spawn, and the document must not claim otherwise.** Folding `hook-relay`, the lint and the record hook into `loom hook` removes Node from the per-tool-call hook path. It does **not** remove Node from `assets/env-isolated-launch.mjs` (192 lines): the env-isolating launcher that Claude runs as the `command` of every stdio MCP server Loom provisions, rebuilding the child's env from a fixed base allowlist plus named `--allow` keys (TS `assets/env-isolated-launch.mjs:1-12`, `@decision fafae623`: never widen `BASE_ALLOWLIST` to cover a secret-shaped name). It also maps to no crate in section 2: it belongs to the `loom-engine` settings writer's MCP config (the argv it writes) and to a `loom exec-isolated` subcommand if it is ported. Node stays a host dependency anyway for `@playwright/mcp` and for `claude` itself (App B row 12), so the plan's "Node stays on the host" is unchanged; the narrower, accurate claim is only that **the hook path stops launching a Node process per call**. Whether `env-isolated-launch` is also ported to the binary or kept as a shipped `.mjs` is a separate, smaller decision that this document does not make (risk 16); `@decision fafae623` is KEEP either way.
4. **The cost is real and verifiable.** `comment-anchor-lint.mjs` is 1,907 lines, not a small grammar: the rules and measured corpus numbers are in the four records, and the port is the largest single item in the asset family. Port it against a differential check: run the `.mjs` and the Rust lint over the same fixture tree and the frozen repo, once, and require identical findings. After cutover the `.mjs` is deleted and the Rust tests are the oracle. If that cost is judged too high for V06, the fallback in "What would change it" below is the cheaper path.
5. **Mechanics.** The hook command written into Claude settings becomes `"<loom binary>" hook <name> ...`. The binary path is known to the daemon; the `loom-engine` settings writer owns it. `vault-lint.mjs` and `decision-records.mjs` move the same way in the same change, so there is no mixed state.
6. **What carries over exactly:** the layout-agnostic scope and its exclusions (`03fbb126`), the block-boundary rule at abutting doc comments (`01e09f28`), JSX `{/* */}` recognition (`04d9f322`) and the SQL and trailing-comment handling without widening block extraction (`0c474dda`). The triage's note that the 175 orphan anchors are test-fixture literals applies: the Rust lint's own tests build fixture ids at runtime so no literal anchor sits in the tree.

**The `loom hook` command line, pinned.** The relay's argv order and meaning are the contract with the settings writer and with `/internal/hook`: `loom hook relay <sessionId> <port> <hookToken>`, the same three positional arguments in the same order as TS (`assets/hook-relay.mjs:1`, `node hook-relay.mjs <sessionId> <port> <hookToken>`). It reads the hook JSON on stdin, POSTs `{sessionId, hook, token}` to `http://127.0.0.1:<port>/internal/hook`, and **always exits 0**. The token is per session, minted at spawn and baked into the command written to that session's settings (TS `pty/claude-settings.ts:136`, card `a2407ed4`). It rides argv, so it is visible to a co-resident reader of the settings file; that ceiling is inherited from `93249b52` and is not closed by this design (see 5.3). The token is never logged by either side.

**What would change it:** a decision that Node stays a supported runtime for hooks anyway and that the dual grammar is acceptable. Then KEEP the `.mjs`, add the parity test between it and the Rust `decisions_for` and the advisory, and accept it as a permanent cost.

## 7. Where each concern lives (porting orientation)

| Concern | Crate | Shape in Rust |
|---|---|---|
| Session FSM, drain, kickoff, resume/fork/recycle | `loom-session` | actor + `Phase` + pure `plan_drain` |
| Hook ingress (`/internal/hook`) | `loom-gateway` → `SessionHandle::deliver_hook` | `Tier::LoopbackHookToken` handler (loopback check, per-session token, non-blocking enqueue); engine session id mapped to Loom session id by the registry |
| MCP role routers and conditional tools | `loom-mcp` | registry as data; `enabled` predicates replace TS conditional registration |
| Merge, quarantine, watermark and trust ledger | `loom-git` + `loom-orchestration` | `GitRunner` with containment; the ledger is a `loom-store` repository |
| Gate semaphore, merge-gate, deploy | `loom-orchestration` | gate actor, `GatePermit` |
| Config layers | `loom-contract` | one `resolve_config` |
| Supervisor (exit 75) | `loom` bin, `supervise` subcommand | dev/self-host only, as today |
| Packaging, service install, update | `loom` bin | per-platform npm packages (plan §2) |

## 8. Departures from the plan's §5.1 sketch

Each is a re-examination, not a preference.

- **One DB thread, no read pool** (3.3): YAGNI until measured; upgrade path is local.
- **Satellites are modules until a boundary appears** (section 2): the plan listed companion, connections/keys, vault, skills, codescape, python and webhooks as satellites. Only keys (trust boundary), vault, skills and companion (own dependencies) are crates. Codescape supervisor, python venv and outbound alert formatting live inside `loom-orchestration` or `loom-skills`. Inbound webhooks and poll jobs are dropped by owner decision.
- **`contract` holds the wire types and `config`, and only those.** No behaviour beyond pure resolution and classification, so a web or judge consumer never links daemon logic.
- **`engine` is a separate crate with a concrete claude adapter.** The plan had `engine` adapters inside the session path; here the session crate calls `ClaudeEngine`, so the volatile Claude Code contract changes in one crate and its pure parts are tested against recorded corpora without a PTY. No `Engine` trait and no `Clock` trait until a second implementation exists (codex is port-later).
- **MCP tool surface checked by types, not by name sweeps** (5.3): replaces a class of TS tests rather than porting them.
- **Gate retry is split in two and put to the owner** (6.1): the single-file output-scraping retry is recommended for prune (inventory row O04 names it as port, so it needs owner approval), the transient-kill retry is kept. Emit-compare is already dropped by the owner (O07).

## 9. Risks left for P2(b) and later

P2(b) is the thin vertical slice (`a86610e4`): a store on a database, two REST routes (`GET /api/sessions`, `GET /api/projects/:id/board`), and the `loom-tasks` router at `/mcp/:sessionId`. The table says which risk the slice can test and how. Rows marked **No** are named gaps, not passes.

**Precondition for P2(b), not a risk to measure: never boot a daemon on an unsanitized copy of a real database.** A copy of `loom.db` keeps every absolute `repoPath`, `worktreePath` and `vaultPath`, which point at the owner's real repos, worker worktrees and vault. A daemon booted on it runs boot reconcile and worktree GC against those paths, and may resume real sessions (project memory `a-db-copy-still-points-at-real-repos`: a reconcile replay on a copy reached a compare-and-swap branch delete on a real repo; an isolated `LOOM_HOME` and port did not protect the branches). The slice therefore **prefers a hermetic fixture database** built for the purpose (the judge's own seeded data), and where a real-shape copy is needed it is sanitized first (every `repoPath` pointed at a local `git clone --local --no-checkout`, every `worktreePath` and `vaultPath` at scratch dirs) and **a zero-count query proves it** (no row left matching the owner's repo, worktree or vault roots) before any daemon, TS or Rust, is started on it. The Rust slice is read-only, but the TS daemon it is compared against is not, so the rule binds the comparison run too.

| # | Risk | P2(b) can test? | How or what is needed |
|---|---|---|---|
| 1 | Single DB thread becomes a head-of-line bottleneck (a slow FTS or list query blocks every other call). | Yes | Replay the two routes plus a deliberately slow query concurrently; read the thread's own queue-depth and latency log; compare p99 with the TS daemon on the same sanitized database. |
| 2 | Idempotent-migration parity: Rust boot must be a no-op on a current DB and reach the same schema from an older one; a second daemon (TS) on the same file would corrupt state. | Partly | Boot on a sanitized current database and one a few migrations old; compare `sqlite_master` dumps to TS. **Not testable:** the coexistence rule, because TS has no documented single-daemon lock on the DB file (unverified); needs a decision (a lock file in `LOOM_HOME`). |
| 3 | `rmcp` fit: per-session URL scoping at `/mcp/:sessionId`, `tools/list` varying by role, stateless streamable HTTP, and API churn (3 majors in 5 months). | Yes | Mount `loom-tasks` under axum with the session id extracted from the path; assert `tools/list` per role; assert `rmcp` is imported by `loom-mcp` alone; a real `claude` calling the tools is plan criterion 6. |
| 4 | **Run-to-completion atomicity lost.** Every TS synchronous read-check-write sequence is atomic for free; two awaited store calls from different actors can interleave (check-then-claim, read-modify-write, counters, insert-if-absent). The porting rule in 3.3 (one closure per sequence) is only as good as the reviewer. | **No** | The slice is read-only and single-caller, so it cannot interleave anything. Needs a P8 review checklist over every repository method and a concurrency test per claim-style operation (two concurrent claimers, exactly one wins), plus the TS call sites that rely on it found by reading, not grep. |
| 5 | Job-object assignment race for ConPTY children (`portable-pty` cannot start a child inside a job), `process-wrap`'s suspended-assign-resume and kill-on-close, and the spike's open question 4 (graceful stops escalate after a hard-kill boot). | **Resolved for the job race**, see 6.2.1 | Both start-inside-the-job shapes held at zero survivors; `loom-pty` creates its own ConPTY child. Open question 4: the plain forker's Ctrl-C was dropped before any handler ran on this host; calling `SetConsoleCtrlHandler(NULL, FALSE)` in the child restored it and the retry-pair test then passes on Windows, so the cause is a console that ignores Ctrl-C (inherited ignore state is inferred, not shown); a raw-mode child that reads ETX, claude's shape, exits without any of that. |
| 6 | Tiered witness (`Human`, `Elevated`, `Agent`) and `route(Tier, ...)` ergonomics, and the per-tier mint features: cheap to write, but unproven that real handlers and tests stay readable and that the feature check is not bypassed. | Yes | Implement one human-only REST write, one elevated and one agent MCP tool, and the two read routes with it; the `cargo xtask ci` mint checks (feature owner, source scan, per-crate check, mint-absent fixture). |
| 7 | Wire fidelity: absent-vs-null, integral numbers, error bodies, status codes. | Yes | Byte-compare after normalization against the TS daemon on the same database, using the judge's normalizer; seed fixtures for `null`, absent, `42` and `42.0` fields. |
| 8 | Hung Windows filesystem calls exhausting the blocking pool (3.4). | **No** | Needs the worktree-removal work in P8 to observe real hangs; fallback is a killable child process. |
| 9 | The gate-retry owner decision (6.1): wire, history, UI and doctrine consumers of `failingTest`, the WEAKER PASS signals, and the transient-kill nudge wording; and how existing `gateRetry` config is handled. | **No** | An owner decision, then a grep of agent doctrine and web for each removed field. The judge has no scenario for them today. |
| 10 | `build.rs` identity staleness in worktrees, including packed refs (6.3). | Yes | Empty commit, rebuild without source changes, assert the reported sha equals `git rev-parse HEAD`; repeat after `git pack-refs --all`. Check `GET /api/deploy-status` carries the sha. |
| 11 | `resolveConfig` duplication (5.2) and the other runtime helpers the web imports. | Partly | Run the shared vector table in Rust; whether the web call sites can take the resolved value from the daemon needs the web owners. |
| 12 | **Hook ingress policy** (3.2): the overflow policy (which hooks are dropped, when a session is declared unhealthy) is a design inferred from the TS relay's no-timeout fetch, not from a read of how the TS daemon behaves when a lifecycle hook is lost; and the `loom hook` 2 s timeout and always-exit-0 are unmeasured against real Claude Code hook timing. | Partly | The judge's hook poster can drive `POST /internal/hook` with a stalled actor stand-in to prove the handler returns at once; **not testable** in the slice: real lifecycle-hook loss behaviour needs the session actor and a real `claude`. |
| 13 | Actor model, drain planner, backpressure and panic isolation. | **No** | The slice has no sessions. Recommended add-on to P2(b) or its own small card: the pure `plan_drain` (with `now`, holds, held-FYI bundling) with table tests ported from the TS drain cases, and one actor over a fake `PtyBackend` under a paused clock. |
| 14 | Gate semaphore details that look like bugs: the squash-guard conversion (`GatePermit::into_squash_guard`), the `ceil(cap / 2)` fair share only while contested, the cross-tier inversion, and how repo-guard-only entries interact with priority (not read). | **No** | Gate actor table tests ported from the TS semaphore cases; read `RepoGuardOnlyDescriptor` handling in `gate-semaphore.ts` first. |
| 15 | Replacing a running `loom.exe` on Windows during `daemon_restart` (a running exe cannot be overwritten), which `distAheadOfProcess` (6.3) assumes can happen. | **No** | A deploy design question for the `loom` bin and supervisor port: build to a side path and swap at relaunch. |
| 16 | `env-isolated-launch.mjs` (`@decision fafae623`) keeps Node on every stdio-MCP spawn and maps to no crate (6.4). | **No** | A separate decision: port to `loom exec-isolated` or keep the shipped `.mjs`; either way the `BASE_ALLOWLIST` rule is KEEP. |
| 17 | Contract pipeline: schemars output (`Option`, enums, `u64`) to TS types that compile under the web's `tsc`. | Yes | Generate types for the two route shapes; run the web typecheck against them; record every manual attribute needed. |
| 18 | Crate granularity chosen on paper: 14 crates plus `loom-authz` may cost too much in incremental build and link time per worktree (plan R8). | Yes | Measure clean and incremental `cargo build` for the slice in a per-branch `target/`; merge crates if link time dominates. |
| 19 | The fixture or sanitized database the slice and the comparison run use (precondition above). | Yes | Build the hermetic fixture, or sanitize and show the zero-count query, before the first boot. |
| 20 | TS decisions not yet applied: 1,255 UPDATE verdicts must be restated in Rust terms at port time. | n/a | Triage CSVs per subsystem, applied by each porter. |
| 21 | Event delivery between session and orchestration (section 2, rule 3): durable events plus wake-up, or per-subscriber `mpsc`; a lost report or exit stalls a merge. | **No** | Needs sessions and a worker; test by killing a subscriber mid-stream and checking it resumes from its last seen event id. |
| 22 | Cost of reimplementing the 1,907-line `comment-anchor-lint.mjs` (6.4). | **No** | Differential run against the `.mjs` on the frozen repo; the fallback is keeping the asset. |

## 10. Decision-record verdicts for this document

This card ports no code, so it carries no TS `@decision` of its own. Verdicts it states on existing records:

| Record | Verdict | Where |
|---|---|---|
| `a2407ed4` (hook token, loopback-secret exemption) | **KEEP** | 5.3, 6.4 |
| `0e5b2045`, `11737292`, `2a79a74c`, `2f0b2e57`, `6c84b87b`, `55cba5c5`, `7ad12202`, `afc89cd5` (single-file retry) | OBSOLETE **if the owner approves the prune**, else UPDATE | 6.1.1 |
| `bcba83a1`, `73a847f5`, `39da2570` (transient-kill retry) | KEEP the feature, UPDATE the wording to Rust names | 6.1.2 |
| `4b8f2b6e` (`GateRejectionDetail`, `failingTest` as diagnosis) | UPDATE (fields stay or go with the owner's 6.1.1 choice) | 6.1.1 |
| `0ec6fb57` (Job Object launcher in deploy) | OBSOLETE | 6.2 |
| `c1072385` (build clock) | OBSOLETE | 6.3 |
| `119fd301` (baked build file lives only in a build output dir) | **UPDATE**: daemon half obsolete, web half kept | 6.3 |
| `e98bf784` (`/api/web-bundle` reads `index.html`, never cached) | KEEP | 6.3 |
| `01e09f28`, `03fbb126`, `04d9f322`, `0c474dda` (anchor lint) | UPDATE (reimplemented in Rust) | 6.4 |
| `9d0c004e` (never import a worktree's lint copy) | KEEP, including its other `Do not`s: keep the asset-contract test or a replacement, and never route the scoped patch fetch through `diffBranch`'s `files` option | 6.4 |
| `fafae623` (env-isolating launcher allowlist) | KEEP | 6.4, risk 16 |
| `c24dd48a`, `92e960d1`, `567b8724` (squash guard, repo serialization, fair share) | KEEP as behaviours | 3.5 |
| `20ff76de` (modal write block) | KEEP as a hold | 3.2 |

The four conditional groups are answered in section 6 and are ready for the owner. Two of them now need the owner for a different reason than a design preference: 6.1 prunes (or not) features that the inventory marks as port, and 6.3 and 6.4 leave a smaller decision each (the web stamp, `env-isolated-launch`).
