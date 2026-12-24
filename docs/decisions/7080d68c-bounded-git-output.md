# 7080d68c — a git call may print only so much

On 2026-12-24 the daemon aborted (`Check failed: i::kMaxInt >= len`): it decoded more than 2 GiB of collected data at once, and every session of every project went with it. simple-git collects a child's whole output and decodes it in one step. Which call did it is not known.

## Decision

`git/bounded.ts` counts stdout and stderr together on all three of its collectors (simple-git, the direct spawn, the win32 job launcher). Past `GIT_OUTPUT_LIMIT_BYTES` (500 MiB) the call fails with `GitOutputTooLargeError`. A call that passes 64 MiB writes one log line (subcommand, folder, bytes, time), so that the next oversized call names itself.

500 MiB, not less: above about 512 MiB the decode already throws. Two shapes did work before and now fail: one call between 500 and 512 MiB, and a call whose two streams are above 500 MiB together. A lower limit waits until every caller that decides something treats the error as a failed read.

## Do not

- Do not lower the limit before the callers that decide something (dirty, merge, reclaim, landing) refuse on a failed read: some of them read a failed `diff` as an empty one.
- Do not raise the limit to the engine's string limit (about 512 MiB) or past it.
- Do not turn the limit into a truncation: "too large to read" is never "clean", "empty" or "not there".
- Do not close the pipes of an oversized simple-git child: a `pre-commit` hook died on them and git committed anyway (measured on Windows, git 2.47).
- Do not count on killing a simple-git child either: simple-git signals only its direct child, and behind `cmd\git.exe` the real git lived on and committed. Stop collecting, drain the rest and let it end. The `block` timer, no longer reset, bounds it.
- Do not drop `errors`: a child that already wrote everything exits 0, and only `errors` turns the cut answer into a failure.
- Do not upgrade simple-git without running `git-output-limit.mjs`: stopping the collection relies on it collecting through `data` listeners on the streams the output handler is given.
- Do not construct simple-git outside `git/bounded.ts`; an instance built elsewhere has no limit.
- Do not assume a mutating command that failed this way did nothing: it may have done all or part of its work, as after a timeout kill.
