# 7080d68c — a git call may print only so much

On 2026-12-24 the daemon aborted (`Check failed: i::kMaxInt >= len`): it decoded more than 2 GiB of collected data at once, and every session of every project went with it. simple-git collects a child's whole output and decodes it in one step. Which call did it is not known.

## Decision

`git/bounded.ts` counts stdout and stderr together on all three of its collectors (simple-git, the direct spawn, the win32 job launcher). Past `GIT_OUTPUT_LIMIT_BYTES` (500 MiB) the call fails with `GitOutputTooLargeError`. A call that passes 64 MiB writes one log line (subcommand, folder, bytes, time), so that the next oversized call names itself.

500 MiB, not less: above about 512 MiB the decode already throws. Two shapes did work before and now fail: one call between 500 and 512 MiB, and a call whose two streams are above 500 MiB together. A lower limit waits until every caller that decides something treats the error as a failed read.

## The transcript tail

`sessions/context.ts`'s `readIncrementalTail` read everything appended since the last call in one go. A read over 2 GiB aborts node 22.16.0 (`Assertion failed: args[3]->IsInt32()`, not the message above), and a decode over about 512 MiB throws, after which the offset never moved again. All of a transcript is unread at a daemon start, when a session's reader entry was dropped on its exit (so also on resume), and after a fork or recycle. It now reads 16 MiB at a time and hands each piece's lines on; a line over 256 MiB is left out and said once.

## A transcript that cannot be read

Both whole-file parsers answered `[]` on any failed read, so a transcript over about 512 MiB looked like a session that never did anything. A missing file is still `[]`; any other failure throws `TranscriptContentUnreadableError`, and the callers that decide from "no turns" ask `transcriptMayHaveTurns`, which answers true for it.

A manager's or Platform Lead's dropped kickoff is the exception: nothing else ever asks about it again. It asks `transcriptTurnState`, records `deferred` on `unread`, and re-checks with a doubling wait (30 s to 10 min) until the file is read.

A line's content never makes a fold throw (a line that is not an object is skipped, a `null` block too): the line stays in the file, so the throw would come back on every read. The incremental readers store their position before folding a piece's lines, and each sampler catches per session. The whole-file parsers skip the same lines: they are called from the kickoff re-check's timer, where a throw ends the daemon. That timer also catches everything and asks again; accepted with it: when the drop's `appendEvent` fails after the Lead's live nudge was sent, the retry nudges the Lead a second time (the board task and the event stay single). The usage sampler moves its last-seen total only after the sample's row is written.

## The gate stamp

`computeWorktreeGateStamp` hashed a failed `diff HEAD` as an empty one, so two contents of a dirty tree stamped alike. A diff that cannot be read, too large included, now gives `head: null` (always stale), with the tree still reported dirty and its files named. The HEAD that was read stays in `headRead`: a red self-check is recorded on it (a green one never), and a batch refusal names it.

## Do not

- Do not lower the limit before the callers that decide something (dirty, merge, reclaim, landing) refuse on a failed read: some of them read a failed `diff` as an empty one.
- Do not raise the limit to the engine's string limit (about 512 MiB) or past it.
- Do not turn the limit into a truncation: "too large to read" is never "clean", "empty" or "not there".
- Do not close the pipes of an oversized simple-git child: a `pre-commit` hook died on them and git committed anyway (measured on Windows, git 2.47).
- Do not count on killing a simple-git child either: simple-git signals only its direct child, and behind `cmd\git.exe` the real git lived on and committed. Stop collecting, drain the rest and let it end. The `block` timer, no longer reset, bounds it.
- Do not drop `errors`: a child that already wrote everything exits 0, and only `errors` turns the cut answer into a failure.
- Do not upgrade simple-git without running `git-output-limit.mjs`: stopping the collection relies on it collecting through `data` listeners on the streams the output handler is given.
- Do not read or decode a transcript's whole unread tail at once, and do not gather every piece's lines before folding them.
- Do not report a total from a read that failed part way: below the recorded one, the usage delta books it as a fresh start.
- Do not answer a failed transcript read with no turns, and do not decide "nothing happened" from `readTranscript`: ask `transcriptMayHaveTurns`.
- Do not build a gate stamp from a diff that was not read: no `catch(() => "")` on it.
- Do not drop the HEAD of a stamp whose diff was not read (`headRead`): a red self-check without a tip lets that tip land ungated. And do not let `headRead` make anything current, or let a green row take it.
- Do not treat an unread transcript as a late confirmation where nothing else asks again, and do not fold lines before the position they end at is stored.
- Do not construct simple-git outside `git/bounded.ts`; an instance built elsewhere has no limit.
- Do not assume a mutating command that failed this way did nothing: it may have done all or part of its work, as after a timeout kill.
