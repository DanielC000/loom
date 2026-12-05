# Rust port: full architecture (P4)

Card `1dc73bd9`, output 1 of 5. This refines the approved P1 sketch (`docs/architecture.md`, owner-approved 2026-11-16) with what P2 and the judge showed and what the port order needs. It does not repeat the sketch: the crate map, the actor and DB-thread design, the gate-permit model, the error model, the trust witnesses and the four CONDITIONAL answers stay as written there, and where this file says "sketch section N" it means that section. This file adds the build-time structure, the per-crate ownership and public interface by port step, the event model, the shutdown and boot order, and the mapping of each open risk to the step that closes it.

## 1. What P2 established, and what it changed

- The five crates built for the slice (`loom-contract`, `loom-store`, `loom-mcp`, `loom-gateway`, `loom`) are the first five of the sketch's map and stay as they are. The slice compared equal to TS on the judge's normalizer (36 of 36 parsed values, 34 of 34 raw bodies) on its two routes and two tools.
- The spike (`spikes/pty-host`) showed 50 of 50 boots to ready on both OSes, byte-identical prompt echo on its corpus, and zero surviving descendants in 80 kill checks (`spikes/pty-host/RESULTS.md` 9, 11 and 33: 40 per OS). It did not run the 24 h, 8-session soak (deviation: 4 h, 4 sessions on Windows, `RESULTS.md` 37; the Linux soak was not run, `RESULTS.md` 42) and did not settle the Job Object assignment race for the ConPTY child (risk 5). Both stay open and are scheduled in the port order (P8-4, opening card).
- The slice's `TieredRouter` already makes "no route without a tier" a privacy property. P4 keeps it and moves the tier witnesses into a tiny `loom-authz` crate (P8-0) so the store, git and service crates can name them, as the sketch's section 5.3 requires.

## 2. Build structure

- **One workspace, one binary.** `crates/*` are members; `spikes/pty-host` stays excluded. Per-branch `target/` directories under `$LOOM_PROJECT_WORK_DIR/<branch>/target` (shared bare build output would link another branch's binaries); `sccache` for object caching, which is content addressed and safe to share.
- **Crates are created by the step that needs them**, not scaffolded ahead: `loom-authz` and `xtask` in P8-0, `loom-keys` and `loom-skills` in P8-2, `loom-pty` and `loom-engine` in P8-4, `loom-session` in P8-5, `loom-git` in P8-6, `loom-orchestration` in P8-7, `loom-vault` in P8-9, `loom-companion` in P8-10. An empty crate is dead code.
- **Granularity is a measured decision** (risk 18): P8-0 records clean and incremental `cargo build` times for the slice in a per-branch `target/`. `loom-keys` is not folded into `loom-gateway`: `loom-engine`, `loom-mcp` and `loom-session` need it, and folding would make them depend on the L3 gateway crate, which the dependency rule forbids. If link time dominates, the candidate to merge is `loom-skills` into `loom-engine` or `loom-session` (its consumers), decided from the measurement. The dependency rules (rulebook 7) apply to whatever crates exist.
- **Workspace lints** (rulebook): `unsafe_code = "deny"` at the workspace (relaxed locally in `loom-pty` and `loom-git`), the `clippy::unwrap_used`, `expect_used`, `panic`, `await_holding_lock` denies already present, plus `disallowed-methods` for blocking calls in `clippy.toml` (rulebook 14).
- **CI** (one workflow, both OSes): `cargo fmt --check`, `clippy --all-targets -D warnings`, `cargo test`, the `cargo metadata` dependency and feature checks, the EOL guard, the judge step subset. A release job builds per-platform packages (P8-11).

## 3. Per-crate ownership and public surface, by step

Each row says what the crate owns, what it publishes, and the one thing it must never do. Signatures are intent, the first card that touches the crate fixes them.

| Crate (step) | Owns | Publishes | Never |
|---|---|---|---|
| `loom-authz` (P8-0) | the `Human`, `Elevated`, `Agent` witnesses, the sealed `Authorizes` trait, the mint features | the three types and the trait | offers a public constructor |
| `loom-contract` (P8-1) | wire types, ids, enums, config layers and `resolve_config`, `Classify`/`ErrorKind`, `JsNumber`, `Maybe<T>`, `Redacted`, `Secret<T>` | types and pure functions | does I/O or async |
| `loom-store` (P8-1) | the DB thread and the one connection, all migrations, one repository module per aggregate (projects, agents, profiles, sessions, tasks, memory, requests, events, gates, ledger, schedules, connections metadata), `db-backup` on its own read-only connection | `Store::call`, `Store::read`, the repositories, `EventLog` (below) | exposes a `Connection` or a transaction handle across an await |
| `loom-keys` (P8-2) | secret envelope, API-key and gateway-token hashing, connection credential storage | `verify_gateway_token`, `verify_api_key`, `Credential::resolve` | logs or returns a secret; depends on anything above L1 |
| `loom-skills` (P8-2) | the skills store under `LOOM_HOME`, seed, adopt, injection into a session's `.claude/skills` | `SkillStore`, `inject_for(session)` | auto-advances a customized skill |
| `loom-pty` (P8-4) | PTY backends, the I/O threads, DSR reply, the job object or process group, kill, descendant sweep | `PtyBackend`, `PtyChild`, `ProcessTree` | interprets output |
| `loom-engine` (P8-4) | spawn recipe, argv and env, footer and mode reading, echo matching, settings and hook-config writers, transcript readers | `ClaudeEngine::spawn_spec`, `read_footer`, `matches_echo`, `transcript` | spawns a process itself |
| `loom-session` (P8-5) | one actor per live session, `Phase` and `Holds`, `plan_drain`, kickoff, resume, fork, recycle, session-row reconcile, terminal attach | `SessionHandle`, `SessionRegistry`, `SessionEvent`, `EventSink` | knows `loom-orchestration` exists |
| `loom-git` (P8-6) | the bounded runner, worktrees, provisioning, the human writers, the watermark and ledger operations over `loom-store` | `GitRunner`, `Worktrees`, `GitWriter` (takes `&Human` or `&Elevated`), `Watermark` | calls `git` outside the runner; shares a `node_modules` across worktrees |
| `loom-orchestration` (P8-7, P8-8) | gate actor, gate runner, workers and managers, wakes, scheduler, restart intent, crash-orphan derivation, landing, quarantine | `GateSemaphore`, `Orchestrator`, `Landing` | is called by `loom-session` |
| `loom-mcp` (P8-2 on) | tool registry as data, the role routers, the `rmcp` adapter | `Registry`, `router_for(role)` | exposes a tool whose witness the surface cannot mint |
| `loom-gateway` (P8-2 on) | axum app, tiers, REST and WS handlers, static assets, `/internal/*`, hook ingress | `serve(AppState)` | touches SQLite or the filesystem synchronously |
| `loom-vault` (P8-9) | versioner, reader, `anchors` (grammar, lint, record extract, `decisions_for`) | `Vault`, `anchors::{scan, extract}` | executes code from a worktree |
| `loom-companion` (P8-10) | Telegram channel, bindings, persona, voice | `Companion` | reaches a session except through `SessionHandle` |
| `loom` bin (P8-1, P8-11) | composition root, typed `Env`, CLI subcommands, `supervise`, `hook` | the binary | holds domain logic |

Handler shape: a gateway or MCP handler resolves its caller to a witness, calls a **service function** that takes the weakest witness it allows, and maps the result with the one edge mapper. Service functions live in the crate that owns the aggregate (`loom-orchestration` for gates and workers, `loom-store` repositories for pure CRUD), never in the gateway.

## 4. The event model (settles sketch section 2, rule 3)

The sketch requires that semantic events never ride a lossy channel; this fixes the mechanism once so the session and orchestration cards do not each invent one.

There are two kinds of signal, and they do not share a mechanism, because TS does not.

- **Lifecycle transitions are level-triggered session-row state.** TS delivers exit, busy and idle, context and rate-limit transitions as in-process `PtyHostEvents` callbacks (`pty/host.ts` from line 4368), and their durable form is session-row columns: `process_state` and `rate_limited_until`, `rate_limit_deadline`, `rate_limit_bailed_at` (`process_state` at `db.ts` 540, the rate-limit columns at 608 to 626). They are not `orchestration_events` rows. Rust does the same: the session actor writes the row (`Store::call`), then publishes the new registry snapshot on a `tokio::sync::watch`. A subscriber (idle, context and rate-limit watchers, orchestration's worker tracking, `/ws/fleet`) reconciles from the snapshot and the rows, not from a stream of edges, so a lost or coalesced wake-up costs latency and never a transition. Boot reconcile reads the same columns.
- **Semantic events are the rows TS already writes, and only those.** `OrchestrationEventKind` (`shared/src/types.ts` 1093) is the closed set: `worker_report`, `spawn_worker`, `message_worker`, `stop_worker` and the escalation and forensic kinds. For these the order is row first, then watch, then cursor. `EventLog::append(event) -> seq` is a store call that inserts and returns the integer `seq`; the event `id` is a caller-supplied TEXT (`db.ts` 8738), unchanged. The wake-up is a `watch<u64>` of the highest `seq`, updated after the insert commits; a subscriber loops (wait for the watch, read rows after its cursor with `Store::read`, handle in order, record the cursor), so a subscriber that starts, restarts or lags re-reads from its cursor. In-process cursors replay from a documented start point on boot.
- **No new event kinds, no new schema.** `orchestration_events.manager_session_id` is `NOT NULL` (`db.ts` 691), so a session-only transition has no legal row, and non-durable kinds are deleted with their session (`db.ts` 5258 and 6849). Adding kinds for exits or idle would diverge the wire and the schema (rulebook 24 and 26). Rust therefore writes no row for a lifecycle transition.
- **Session to orchestration** uses the `EventSink` trait that `loom-session` defines: for a semantic event the actor calls `sink.publish(event)`, which appends the row and bumps the watch; for a lifecycle transition the actor writes its own row and publishes the snapshot. The sketch's in-process `mpsc` is dropped. A purely transient notification (a UI refresh) stays a `broadcast`.
- **The fleet socket** (`/ws/fleet`) is a subscriber of the registry snapshot watch and, for event frames, of the same event log, with the slow-consumer drop policy (sketch section 3.2).
- **Idempotence rule:** a handler may see an event twice (restart, retry) and must be safe; non-idempotent effects key on the event id.

## 5. Concurrency refinements

- **Ownership table** (extends sketch section 3.1): live session state, `Live` queue and holds, one actor per session; the gate queue, one gate actor; the scheduler's timers, the scheduler task; the DB connection, the DB thread; each watcher's cursor, that watcher; the config, a `watch<Arc<PlatformConfig>>` that every reader borrows (so `maxConcurrentGates` and the other live settings are read at the decision, never cached); the registry map, a `std::sync::RwLock` never held across `.await`. Nothing else is shared mutable.
- **Config as a live value:** the platform and project override layers are rows in the store; a write commits and then publishes the new resolved snapshot on the watch. A reader holding an old snapshot finishes its decision on it. No default is read from a static after startup (TS convention: one `resolveConfig`).
- **Timeouts are explicit:** every external call (git, a gate command, an HTTP fetch, a hook relay) has a named bound in one `limits` module, so the environment overrides (listed in `crates/loom/tests/env-vars.tsv`) and the owner-set gate timeouts have one home.
- **Backpressure limits** are named constants. Only the coalescing bounds are TS values (5 messages and 20,000 bytes, `pty/host.ts` 1109 and 1110). The command channel size (256 as a starting sketch value), the hook queue size, the `FsBudget` (8 permits as a sketch value) and `max_blocking_threads` (64 as a sketch value) are sketch values to be set and recorded in `limits` by the card that implements each, from measurement.
- **Process containment** is `loom-pty`'s and `loom-git`'s; no other crate calls `tokio::process` directly except through `loom-git`'s runner or `loom-pty`.

## 6. Boot and shutdown order

Boot (one function in the `loom` bin, each step a call into one crate, failing fast with an error that names the step):

1. read `Env` once (the variables in `crates/loom/tests/env-vars.tsv`);
2. take the `LOOM_HOME` lock file (decision D4 in the gap inventory);
3. open the store, run the migrations on the DB thread;
4. resolve config and publish the watch;
5. seed (profiles, agents, presets, the setup home, bundled skills) and run the idempotent upgrades;
6. build the registry, gate actor, scheduler, watchers (subscribe from their cursors);
7. boot reconcile: session rows first (`loom-session`), then the crash-orphan derivation (`loom-orchestration` asks `loom-session` to resume what it names), then worktree GC protecting those worktrees;
8. bind the gateway, write the PID record, start the watchers' timers.

Shutdown (sketch section 3.6): stop accepting, cancel gateway tasks, stop sessions gracefully (they stay resumable), drain the DB channel, run the second-connection backup only if configured, exit; `loom stop` and `/internal/shutdown` use the same path.

The reconcile ordering above is the one place the TS order matters and is tested by the `persist-crash-recovers-in-flight-worker` scenario.

## 7. Where the open risks close

The sketch lists 22 risks. This table assigns each to the step whose card closes it and the form of closure, so no risk stays "left for later" without an owner.

| Risk | Closed by | Form |
|---|---|---|
| 1 DB thread bottleneck | P8-1 | the thread's queue-depth and latency log on the slice plus the first write-heavy route; a read pool only if measured |
| 2 migration parity, coexistence | P8-1 | `sqlite_master` differential on three fixtures; the lock file |
| 3 `rmcp` fit | P8-2 | role-varying `tools/list` through the registry; `rmcp` confined to `loom-mcp` (CI) |
| 4 run-to-completion atomicity | P8-1 on, every step | rulebook 17, per-method concurrency tests |
| 5 Job Object assignment race, `process-wrap` helpers | P8-4 opening card | read the helpers or run an adversarial fast-forking child; fall back to `windows-sys` |
| 6 witness ergonomics | P8-0, P8-2 | the `compile_fail` test and the feature check in CI; the first human-only write route |
| 7 wire fidelity | every step | rulebook 24, 25 and `slice-compare` extended per family |
| 8 hung Windows fs calls | P8-6 | the `FsBudget` test; killable child only if a hang is seen |
| 9 gate-retry owner decision | decided 2026-11-16 | applied in P8-7 (single-file retry and `failingTest` dropped, whole-run retry kept, generic diagnosis added) |
| 10 `build.rs` identity staleness | P8-11 | empty-commit rebuild test, packed-refs case |
| 11 `resolveConfig` duplication | P8-1 | shared vector table |
| 12 hook ingress policy | P8-2 | stalled-actor handler test; lifecycle-loss behaviour with the actor in P8-5 |
| 13 actor model, drain planner | P8-5 | `plan_drain` tables, actor over a fake backend |
| 14 gate semaphore details | P8-7 | table tests; read the repo-guard-only handling first |
| 15 replacing a running exe on Windows | P8-11 | build to a side path, swap at relaunch; the supervisor smoke |
| 16 `env-isolated-launch.mjs` | P8-9 | decision D5 |
| 17 contract pipeline | P8-2 | generated types compile under the web `tsc` for the first route families |
| 18 crate granularity | P8-0 | measured build times |
| 19 fixture database | P8-1 | the hermetic fixtures; sanitization query for any real-shape copy |
| 20 UPDATE verdicts | every step | PR verdict lists |
| 21 event delivery | P8-5, P8-7 | section 4 (session-row state plus a snapshot watch for lifecycle; row, watch, cursor for the TS semantic kinds), rulebook 18 |
| 22 anchor lint cost | P8-9 | differential run |

## 8. What this file deliberately leaves open

- Exact function signatures: the first card per crate sets them against the judge's real calls.
- The hook queue's size and the `FsBudget`'s timeout values: set from the TS constants in the cards that implement them, recorded in `limits`.
- The Job Object mechanism for the ConPTY child: the P8-4 opening card decides it with evidence; this file does not guess.
- Codex: when H02 is picked up, the `Engine` trait is extracted from `ClaudeEngine` and `plan_drain` is extended; nothing here prepares for it (YAGNI).
