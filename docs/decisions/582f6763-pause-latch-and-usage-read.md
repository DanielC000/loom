# 582f6763 — one pause latch behind every pause check, and the Claude usage-limit read

The Rust daemon had three pause traits for one human pause (`wake::PauseControl`, `recycle::Paused`, and `cap_drain::DrainHost::is_paused`) and
no usage read at all. This card builds the one latch, the one usage read, the routes that set the latch, and swaps the stand-ins out at the sites
that were not main's to wire later.

## What was built

- `loom_gateway::PauseLatch` (`pause_latch.rs`): the in-memory scope registry of TS `OrchestrationControl` (orchestration/control.ts). Scopes are
  `"global"` or a manager's session id, kept in first-pause order; `is_paused(id)` is "global or `id`"; `is_globally_paused()` is "global" alone;
  an on-change listener runs after every `pause` and `resume`, including a no-op one, and a panicking listener never breaks the call. One
  `sequencing` lock is held from the mutation through the listener, so the fleet `status` frames leave in the order the changes were made; the
  listener (a snapshot and a queue push, never an await) is the only code under it.
- `POST /api/orchestration/pause`, `POST /api/orchestration/resume` (`Tier::Human`) and `GET /api/orchestration/status` (`Tier::Public`), with TS's
  reply shapes: `{ok:true, pausedScopes}` and `{pausedScopes, schedulerEnabled}`. The fleet `status` frame
  (`{t:"status", pausedScopes, schedulerEnabled}`) is broadcast from the latch's listener, as server.ts 977-979 wires it.
- `loom::usage::ClaudeUsage` (the `UsageGate`): `isLikelyNearClaudeUsageLimit` over `<home>/tmp/claude-usage.json`, with
  `platform.rateLimit.recencyWindowMs` resolved from the platform config on every call (`PlatformWindow`).
- The seams are one: `recycle::Paused` and `NeverPaused` are deleted; `Recovery`, `ResumeRecoverer` (the crash watcher) and `Lifecycle` take
  `Arc<dyn wake::PauseControl>`; `main` builds one latch and hands the same one to all of them and to the gateway. `wake.rs` reads the usage gate
  inside `spawn_blocking` (it reads a file and the store).

## The guard on the two writers

TS's `pause`/`resume` routes carry no guard of their own. They are covered by the uniform `/api/*` write guard (server.ts 837-912: the loopback secret
as `Authorization: Bearer`, from a loopback peer) and are absent from the remote allow-list, which holds only `GET /api/orchestration/status`. In Rust
that is `Tier::Human` (a bearer from a loopback peer: 401 without one, 403 from a non-loopback peer) and the remote table is unchanged.

## Verdicts on the TS records read

| Record | Verdict |
|---|---|
| sha:5d398a7b the pause registry is in memory because a restart is the safe failure | KEEP: `PauseLatch` is never persisted; a restart is "nothing paused" |
| 2110726d a known reset must never be capped down to the recency window | KEEP: a parsable `lastResetsAt` decides alone (`now <= reset`); the window is read only when no reset is usable |
| e6277d9c park/unpark (`killAllWorkers` must also stop a parked worker) | KEEP, not here: `kill` is card acc6c907 and must keep that. The pause half is here: the park-wake path reads the latch (`wake/park.rs:75`) |
| 4a22aab8 register websocket before guard hooks | OBSOLETE: axum has no hook ordering; `/ws/fleet` is its own tiered route |
| 91ac2b79 / 09b14f15 `ignorePause` on the recovery question | KEEP, unchanged: `will_recover(_, ignore_pause)` now reads the shared latch |

## Intentional behaviour changes and named gaps

- **Nothing in Rust WRITES `claude-usage.json` yet.** `recordClaudeRateLimit`, `clearClaudeRateLimit`, the rate-limit watcher and
  `/api/usage/limits` (and its clear-hold) are card 43808cfa. Until then the gate reads only a file a migrated home or a human put there, and a
  Rust-only home is never limited.
- **`POST /api/orchestration/kill` is not here** (card acc6c907, `docs/decisions/acc6c907-kill-all-workers.md`); `killAllWorkers` pausing the global
  scope first is that card's.
- **A pause `scope` that is not a string is a 400** in Rust. The reference would latch a number or an object as a scope no manager id can match, a
  stuck entry in `pausedScopes`. `null`, an absent `scope` and a non-object body all read as the global scope, as `scope ?? "global"` does; an
  empty string is a scope of its own.
- **An unreadable recency window is handled per caller, as in the reference.** The wake tick resolves its config before its claim loop (wake.ts
  ~199-201), so there an unknown window SKIPS THE WHOLE PASS: nothing is claimed, resumed or put back (`UsageGate::try_is_limited` returns the error;
  a live session's wake is not fired either). The schedule runner holds every slot (`is_limited` answers limited), which starts nothing, the same
  effect as its tick throwing on the config read. A usage read that PANICS holds in both.
- **Time members follow `new Date(x)`, measured against Node** (`judge/runs/582f6763/node-date-measure.txt`). Matched: a full ISO date-time with `Z` or
  a colon offset, date-only, year-month, year, any fraction, and a JSON number as epoch milliseconds. NOT matched (read as unusable, so the recency
  window decides instead of a reset): a date-time with no offset (Node reads local time, so the answer depends on the host zone), a space for `T`, an
  offset without its colon, lowercase `t`/`z`, legacy spellings (`Dec 15 2026`), and the JSON values `true`, an array and an object. Loom's own writer only
  ever wrote `toISOString()`. The failure DIRECTION differs by member, and neither is reachable in practice: a HIT Rust cannot parse but Node can reads
  as no hit, so the account is NOT limited (fails open); a RESET of `true` (Node: 1 ms, long past, so clear) reads as unusable, so Rust falls to the
  recency window and holds a recent hit (fails closed).
- **`scheduler_enabled` on the status route and the fleet frame reports whether a runner STARTED**, not what the knobs say. None is started
  (boot-order rows 15a and 20), so `main` passes `false`; the reference reports and starts on one const (index.ts:1244). Boot-order row 20 carries the
  obligation (g): the status reads the same value the runner starts on.
- **The `main.rs` wiring is pinned by no test.** That one latch reaches the `Lifecycle`, the `ResumeRecoverer` and the gateway, and the status's
  `scheduler_enabled`, is distributed inline in `main`. The wiring tests build their own latch. It is closed in this card's LATER round (the gates into
  `scheduler::boot` and the wake ticker), which lifts the distribution into a testable function; `main` is not restructured now because card 5a6b882f
  is editing it.
- **`cap_drain::DrainHost::is_paused` is left as it is.** It has no production host yet; the host that is built must delegate to this same latch.
- **The usage read has no file-type or size bound**: a FIFO at `tmp/claude-usage.json` would hang the blocking thread. That is an obligation of card
  43808cfa (which owns the file's writers), not of this card.

## Do not

- Do not give a new ticker or watcher its own pause or usage trait: take `Arc<dyn wake::PauseControl>` and `Arc<dyn wake::UsageGate>`.
- Do not construct a second `PauseLatch`: a second one answers "nothing is paused" for every reader that did not get the first.
- Do not call `UsageGate::is_limited` on the async runtime: it blocks on the file and the store (`spawn_blocking`).
- Do not persist the latch.
