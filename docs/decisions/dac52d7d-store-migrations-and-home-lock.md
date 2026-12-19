# dac52d7d — store migrations and the LOOM_HOME lock (P8-1 card 2)

`loom-store` boots a home with `Store::boot(home)`: take the home lock, open `<home>/loom.db` read-write inside `spawn_blocking`, run `migrate::run` there, then start the DB thread. The store owns the lock until its last clone drops. The end state equals TS `Db`'s constructor from any earlier shape, proved by `judge/tools/store-migration-compare.mjs` (fresh, a few migrations old with data, the oldest shape, the pre-rename `topics` era, and every older-release shape the judge's `db-legacy-*` scenarios write, captured with `JUDGE_CAPTURE_LEGACY_DB`; `sqlite_master` byte for byte, 15 data probes with a seeded row for every backfill and the `app_meta` values, and a second Rust boot changes nothing; a probe error fails the run).

## How the schema is carried

- `migrate/schema.sql` is the TS `SCHEMA` template literal, verbatim (`db.ts` lines 336-1831 of rust-port at this card). `sqlite_master.sql` keeps the statement text and its comments, so the text is not rewritten. It is normalised to LF at run time, so a Windows checkout and a Linux one produce the same database.
- `migrate/columns.rs` holds the 16 `*_ADDED_COLUMNS` tables in TS declaration order. The order is part of the contract: `ALTER TABLE ADD COLUMN` appends to `sqlite_master.sql`.
- A migration that indexes an added column creates the index after its `ALTER`, never in `schema.sql`.

## Verdicts on the TS records met on this path

| Record | Verdict |
|---|---|
| `5958c149` (no index on `worker_landed_tip` in the schema) | KEEP: the schema/migration split above carries it. |
| `afe1bc90` (credential fan-out is one-shot, marker last, profile columns never cleared) | KEEP, in `migrate/fanout.rs`. |
| `3d19ecc7` (`companion_config` ADD COLUMNs and the `bindings_seeded` narrowing in one transaction) | KEEP. |
| `a8480338`, `012d0089` (narrow `bindings_seeded` only for a refused seed with no binding) | KEEP. |
| `825e4a79` (`secure_delete = FAST`, never an automatic VACUUM) | KEEP. |
| `b98957e9` (`vault_only` backfill atomic with its ALTER) | KEEP. |
| `f549a0ae` (`dismissed_at` backfilled from `read_at` in the ALTER's transaction) | KEEP. |
| `assertProdDbOpenAllowed` (refuse the real `~/.loom/loom.db` from a test) | OBSOLETE for the store: a test-safety guard for the TS test layout. Rust tests use a temp home, and the lock file is the one-daemon guard. |
| The `console.log` lines of the backfills | UPDATE: `tracing::info!` with counts. |
| `eccd874c` (`alertWebhook` masker: "the ONLY masker; never duplicate") | UPDATE: `loom-contract` has no masker yet, so `migrate/purge.rs` holds the one Rust copy, which parses with the WHATWG `url` crate like `new URL`. Card 1 or 3 hoists it into `loom-contract` and deletes this copy; until then the vector table below is the guard against drift. |
| `e5c82138` (the history scan is a diff-accumulator, not a unified projection; the empty-record policy: an empty `sessionEnv` stays `{}`) | KEEP: honoured in `purge.rs` (`session_env_history` skips a masked-empty or unchanged record). |

## Intentional differences from TS

- Transaction scope is wider: TS ran several `ALTER`s unwrapped; here a table's `ALTER`s and their backfill share one transaction. A crash can no longer leave a half-added table.
- Timestamps come from SQLite's `strftime('%Y-%m-%dT%H:%M:%fZ','now')`, which has the same shape as `Date.toISOString()`.
- `maskSessionEnvRecord` and `redactAlertWebhookInConfig` are re-implemented privately in `migrate/purge.rs`, because `loom-contract` has no masking yet. Whoever adds it there should delete this copy.
- The webhook masker parses with the `url` crate (WHATWG URL Standard, the same grammar as `new URL`), a workspace dependency added for this one function: hand-parsing diverged from TS on leading whitespace, out-of-range ports and spaces in the host. `migrate/webhook_mask_vectors.json` holds 36 inputs with the output of the TS masker, generated under node on judgebox by `judge/tools/gen-webhook-mask-vectors.mjs` (provenance inside the file); the unit test replays it.
- `http://١٢٣/` (Arabic-Indic digits as a host): node masks it `http://***`, the `url` crate rejects it (IDNA bidi check) and the Rust masker returns `***`. Still masked, nothing leaks; the vector file pins the TS output and the unit test lists this one input as the known difference.
- `Number(chatId)` whitespace is JavaScript's set (`White_Space` without U+0085, plus U+FEFF), not Rust's `trim()`.
- `Number(chatId)` finiteness is implemented for blank, decimal and `0x`/`0o`/`0b` literals only. A radix literal of 2^1024 or more is `Infinity` in JS (not finite) and a finite integer here; matching it needs round-to-nearest big-integer arithmetic, and no real chat id is that long.
- A non-string `sessionEnv` value is measured as the length of its JSON text, where JS measures `String(v)`. Only corrupt stored data has such a value.
- A history row whose `prior_json` or `next_json` is the JSON `null` makes TS throw and fail the boot; Rust leaves that side alone and masks the other.
- A non-string element in a stored connection list is dropped by the fan-out; TS would carry it. A corrupt row only. An agent's own capability grants are carried as stored (TS filters only the profile's by string slug).

## The lock (owner decision D4)

`Store::boot(home)` takes `HomeLock::acquire(home)` (an exclusive advisory lock, `std::fs::File::try_lock`, on `<home>/daemon.lock`) BEFORE it opens the database read-write, and keeps it for the lifetime of the database connection; a second Rust daemon on the same home gets `StoreError::HomeLocked` (`ErrorKind::Refusal("home_locked")`) without the database being touched. The lock is taken by an async `acquire`, moved into the blocking closure that opens and migrates with no `.await` between the two (so a future cancelled before the move has started nothing), returned with the connection and moved into the DB thread, which drops the connection first and the lock after it. So neither a cancelled `boot` future (the closure runs on, lock held, and releases when it finishes) nor the drop of the last `Store` clone (the thread drains its queued jobs on the read-write connection first) frees the home while SQLite can still write. Tests: `a_held_home_is_refused_before_the_database_is_created`, `the_lock_outlives_the_last_handle_until_the_thread_closes_the_connection`. The cancel half has no test: it would need to cancel `boot` mid-migration; the argument is the closure's ownership of both values and the missing `.await`. Card `efa88b56` extends the same argument to the span before it: the daemon's `boot::prepare` claims the lock first and every blocking job that writes under the home between that claim and `Store::boot_locked(lock)` (home directories, skill seed, boot snapshot) holds a clone of it (`HomeLock` is `Clone`, the OS lock goes when the last share drops), so a future dropped mid-span cannot free the home while such a job still writes; `boot_locked` takes the claim by value and derives the home from it, so the two cannot mismatch. The OS drops the lock on any exit, so a crash leaves nothing stale. `tests/two_process.rs` spawns the `boot` example twice on one home (the second is refused; after the holder exits a third boots), run on Linux and Windows.

## The TS half (primary card `40367708`, rust sibling `6d60de67`)

Not done: a TS daemon neither takes nor checks this lock, so neither direction of TS/Rust exclusion exists yet. Until then the rule is: stop the TS daemon before starting the Rust one. Two hazards for whoever builds the TS half:

- The Rust side holds an OS lock and never writes a pid into `daemon.lock` or deletes it. An `O_EXCL` pid-file scheme on the TS side cannot interoperate with it without a Rust change: the file always exists, and its content says nothing.
- The two OS lock families do not see each other. On Linux, `std` uses `flock(2)`, which is independent of `fcntl`/`lockf` locks. On Windows, `LockFileEx` over the whole range is MANDATORY: another handle's read of the file fails while it is held. So a TS half must use `flock` on Linux and `LockFileEx` on Windows on the same file, or both sides change.

Recommendation: keep the Rust side as it is and give the TS daemon a small native binding for those two calls. The alternative, switching both sides to a pid file with a liveness check, loses the crash-safety the OS lock gives for free.
