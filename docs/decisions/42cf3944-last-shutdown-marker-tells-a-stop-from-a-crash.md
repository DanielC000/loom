# 42cf3944 — the last-shutdown marker tells a stop that was asked for from a crash

Card `42cf3944` (TS, `packages/daemon/src/shutdown-marker.ts`, written by `gracefulShutdown` in `index.ts`). A signal stop exits 0 and `crash.log` only fires on a fatal, so a daemon stopped while the owner was away looked exactly like a crash afterwards. The marker `<LOOM_HOME>/last-shutdown.json` records why the daemon stopped.

Rust port (card `c2d3a68f`, `crates/loom/src/shutdown_marker.rs` and `stopping.rs`):

- Five fields, in this order: `reason` (`signal` or `intentional`), `detail` (the raw reason: a signal name or `POST /internal/shutdown`), `signal` (the name, or `null` for an intentional stop), `at` (ISO time of the write) and `pid`. Pretty-printed with two spaces and a closing newline.
- A reason in `SIGINT`, `SIGTERM`, `SIGHUP` is a signal stop; any other reason is an intentional one.
- Every stop request, from a signal or from the shutdown route, is written with its own reason, one at a time, so the file holds the latest request's record (the TS wrote on every call to `gracefulShutdown`, `index.ts` 2118-2119). The write is awaited for at most one second and never fails the stop: a failure or a timeout is logged and the stop goes on. The one second bounds what the stop waits for, not the write: it runs on the blocking pool and cannot be cancelled, so one that outlives its wait finishes later.
- The file is serialized at the file (`shutdown_marker`): a lock taken inside the blocking job, a ticket per request checked under it so a late write never replaces a newer record, and a temp file renamed over the marker so the record is always whole. The boot's read-and-delete takes the same lock and ticket, so an abandoned boot read cannot delete a newer record.
- The exit is bounded too (`runtime::run`, `shutdown_timeout` of one second): dropping a runtime waits for blocking jobs without limit. The cut applies to EVERY blocking-pool job still running (a skill copy, a route's job), not only the marker's; a marker write cut off by the exit is lost. The flush that follows a signal, or the gateway's end, has an overall deadline of twice the write bound, so a stop from a signal waits at most 5 s in all.
- The first request is written before the drain begins. A signal that arrives while a stop is already under way is written, the requests queued behind it are flushed (only the newest is written), and then it ends the wait; it never returns before its own write has finished or timed out.
- A signal during boot writes only once the boot holds the home's lock (`BootProgress::mark_home_locked`, set right after `ClaimHome`, the first statement of `boot::prepare`, card `efa88b56`): before that the home may belong to another daemon.
- The boot reads it and deletes it before looking inside (`boot::prepare`, step `ReadShutdownMarker`). A corrupt, unknown-kind, wrong-typed or signal-kind record is deleted too. A hard kill writes nothing, so the boot after it finds only what an earlier graceful stop left, and has already deleted that.

## Do not

- Do not write it after the drain or the rest of the teardown: a stall there loses the only trace of why the daemon stopped.
- Do not let a failed or stalled write fail the stop or hold it up past its one-second wait, and do not call that a bound on the write: an abandoned write still runs.
- Do not let a write or a delete reach the file after a newer request's, or write the file in place: go through the ticket and the temp-file rename.
- Do not drop the runtime without `shutdown_timeout`: the exit would wait on an abandoned write with no limit. And do not read that bound as marker-only: it cuts every blocking-pool job, so the graceful teardown must await what must finish (the store's close, in-flight route jobs, a skill seed) before `daemon()` returns.
- Do not keep only the first request's record: a later signal while a drain is held up is the reason the owner will look for.
- Do not write a marker before the boot holds the home's lock.
- Do not parse before deleting, and do not keep the file for a later boot: a stale marker would mislabel a later real crash as a clean stop.
- Do not write one for a `daemon_restart`: its restart intent is its own record.

## Verdict on the TS decision

KEEP. The signal-name classification and the file shape are unchanged. UPDATE: the TS wrote it inside a mutable closure that was reassigned late in boot (`f1366911`); the Rust boot installs the signal handlers first and hands every request to one coordinator (`stopping::Coordinator`), which records it and then lets the gateway drain.
