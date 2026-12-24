# c62544fa — nothing walks the scratch root on the event loop, and a connect needs a message from the client

After a daemon restart, managers came back without their Loom MCP tools. The daemon's event loop had stood still for 120 s, and later 27 s, each time right after a `served_status` call: it sized the scratch root with a synchronous recursive walk, twice on the first call after a boot (the "background" largest-dirs refresh had no `await` before its own walk). Sessions still connecting then ran out of the engine's 30 s connect timeout, which is not retried. Sessions that had connected before the call were unaffected, whatever their role.

## Measured (the owner's host)

- Old, synchronous: 94.9 s and 41.3 s of event-loop delay for the first and a later call.
- New, async, same tree (828,230 entries, 48.7 GiB): 85 s of background walking, longest event-loop delay 20 ms (16 ms with no walk).

## Decisions

- `served_status` and `GET /api/deploy-status` read a cache. A call may START one async walk (`measureScratchRoot`: one filesystem operation at a time, limited in entries and time, marked `truncated`), at most one in flight, not in the first 5 minutes after a boot.
- The claude transcript listing that follows the walk, and the one the scratch GC takes, are async too (`listAllTranscriptIdsAsync`); the GC takes it before it reads any row.
- Not measured yet is `null`, never 0. A truncated sum under the ceiling says nothing about the ceiling (`scratchRootOverCeiling: null`).
- An event loop that stood still logs a `[loop-lag]` line, throttled (`orchestration/loop-lag.ts`).
- A router counts as connected only on a message the client sends after its `initialize` answer (see 80c113f7). `tools/list` and `tools/call` count too, so a client that sends no `notifications/initialized` is not mistaken for a failed one: stopping a healthy worker is worse than missing a dead one. Both engines have been logged sending `notifications/initialized`; only claude is judged.
- Remaining blind spot, accepted: a client that sent one of these while the loop stood still and then gave up counts as connected. It errs towards leaving a session alone.
- Not done: a bound on concurrent resumes. The sessions that started together and connected before the call had no trouble.

## Unreadable is not gone (the scratch GC's deletes)

The transcript listing swallowed every error, so a folder that could not be read for a moment (EMFILE, EBUSY, EACCES, a drive away) made every claude transcript look gone, and the sweep removed those sessions' scratch dirs. Now a failed or absent listing, or a root that holds no transcript at all, removes no claude dir in that pass (one log line, `transcriptArmSkipped` in the outcome); a linked folder whose target is away is unknown, never empty; each transcript-arm delete needs a second look that says positively "not there" (claude and codex), and after it the row must still name that engine id and be past the grace. The cap counts removals, so doubtful rows cannot starve real ones. The report shows `unknown`. Codex rows and the age arm go on when the claude listing fails.

Not covered: `HOME`, `USERPROFILE` or `CODEX_HOME` set in a project's `sessionEnv`. The engine then writes elsewhere and Loom looks in the wrong home (card 20ddf9da).

Also not seen as doubt: a claude projects root that was moved away and recreated and already holds ONE new transcript. Older sessions' dirs go, although their transcripts sit in the moved root. And `EMPTY` covers claude only: a codex sessions root moved away and recreated empty still reads as "absent".

## Still synchronous behind a served_status call

Each can block for about 0.4 to 1 s and has its own card: the codex lookup after the walk, the synchronous git read, and the TypeScript load of the staleness check. The first rule below is about trees that grow without limit; it is not a claim that nothing on this path blocks.

## Do not

- Do not walk the scratch root (or any tree that grows with use) synchronously on a path a running daemon can reach.
- Do not call a "background" function from a request path without checking what it does before its first `await`: that part runs inside the caller.
- Do not report an unmeasured size as 0 or as under its ceiling.
- Do not count an answered `initialize` as a connected client.
- Do not delete anything because a transcript was not found by a look that can fail silently: only a positive "not there" counts.
