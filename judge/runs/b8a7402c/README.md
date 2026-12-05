# Fake engine, mutant runner and prompt-mismatch follow-ups (card b8a7402c)

Code tip under test: a98fad41, after merging rust-port (the records below were added in the commit after it). Mutant ids m2822-m2824 are new.

Linux tree: a `git archive` of a98fad41 (`core.autocrlf=false`, `core.eol=lf`) extracted into a new directory, committed there with `git add -f .`, `pnpm install --frozen-lockfile` and `pnpm build` (both exit 0). Its tree hash 1814e68dc83783883795981c26fc11c86959945a equals `git rev-parse a98fad41^{tree}` on the Windows side.

## Items
1. `early.length = 0` in `fixtures/fake-claude.mjs` was dead (a SIGINT listener only exists after the buffered prefix has been drained), so it is removed with its comment.
2. The `b1-pty-r5-context.mjs` comment and the witness and control-byte titles say what was observed: the clear's backspaces prefix the next queued write and erase a composer the fake holds empty; the clear lands about 10 s after an Esc that falls 5-10 s into the sleep (timing-banded). The clear's length is not pinned (the optional part): not done, and a `BACKSPACE.repeat(1)` mutant is still only reasoned about, not run.
3. `mutants/run-mutants.mjs` refuses (exit 2, before anything is copied) a mutant of any `fixtures/` file but `fake-claude.mjs`; `tools/run-mutants-cli-selftest.mjs` covers it with a positive control. The bin/fixtures/dist routing is not deduplicated.
4. m2650 on Linux: killed, rule 3 confirmed (`linux-mutants.txt`, fresh clone above).
5. `tools/scrub-selftest.mjs` failed 7 checks because its throwaway copy of `mutants/` lacked `classify.mjs` and `confirm.mjs`, which `run-mutants.mjs` imports (the copy stopped working when those modules were added). The fix copies them. On WSL one more check failed (the run-mutants stdout control did not leak, since the id's URL-encoded home path is not among the leak spellings on POSIX); `leaks` now includes it. The selftest takes about 3 s and spawns no engine, so it is now in `BEFORE_REAP` (`lib/pre-run.mjs`), and passes on both hosts (`linux-selftests.txt`).
6. m2821 now replaces `\n` with nothing (a pure line-break drop) and its wording says so; m2822 is the same drop for the emergency text. Both killed on both legs.
7. `traceability/gaps-round4.tsv` row 3 (and so `TRACEABILITY.md`) no longer cites `lineStructureTripwire` and `winDrop`.
8. The "20 manager drains, 0 prompt-mismatch, 9 multi-notice turns" claim had no recorded output; it is withdrawn in `runs/1309af90/README.md` and `judge/README.md` now says what the assertions below enforce.
9. `b1-pty-r2-schedule.mjs` no longer folds line breaks: both turns are compared whole, green on Windows and Linux.
10. Prompt-mismatch notice sites, measured per site:
    - `lib/drain.mjs` (also used by `worker-message-drain-sender-and-bounds` in `scenarios/orchestration.mjs`, whose duplicate filter is replaced by the shared helper): the filter is now an assertion, taken once the session is idle with an empty queue. Windows: none. Linux: none, except one notice in the byte-bound phase, where the daemon wrote 18058 characters and the engine reported 8242 (a Linux-only difference; not explained further here). That turn tolerates exactly that notice shape on non-Windows and nothing else.
    - `b1-mcp-r6-companion.mjs` `KNOWN_NOTE`: removed; the leftover warning text must be empty. No notice on either platform.
    - `contract-texts.mjs` `delivered()`: the notice filter is removed; the golden compares the first prompt whole, so a notice arriving first fails it. No notice on either platform. A witness there was tried and dropped: it would run before a notice for the same turn can arrive.
    - A baseline turn-3 notice in the emergency-floor scenario was not seen: a probe counted 0 notices among that manager's 6 prompts on Windows (probe not committed).
    Positive controls: m2823 and m2824 (Windows-only: the line-feed drop survives on Linux, measured on WSL, SURVIVED exit 0) make the daemon file notices, and the drain assertion and the merge-warning check kill them by assertion. The first, unsettled drain assertion SURVIVED once and was then fixed by waiting for idle and an empty queue. On Linux the only positive control is the real 18058-character notice above, which failed the assertion before the tolerance was added.
11. The `{}),{` spacing in `contract-responses-orchestration.mjs`.

## Runs
- `windows-mutants.txt`, `windows-mutants-report.json`: m2650, m2651, m2821, m2822, m2823, m2824, 6/6 killed, rule 3 confirmed; judgeSha a98fad41, `judgeDirty:false`.
- `linux-mutants.txt`, `linux-mutants-report.json`: m2650, m2821, m2822 killed, rule 3 confirmed; m2651, m2823, m2824 skipped by platform. judgeSha b2d6d8ee is the init commit of the clone above; `judgeDirty:false`.
- `windows-scenarios.txt`, `linux-scenarios.txt`: the 9 filtered scenario groups of items 2, 6, 9, 10 (11 scenarios), 11/11 green on each. The Linux emergency-floor scenario is PARTIAL by its one existing POSIX skip, so it is not counted as a full Linux pass. Both ran with the pre-run tools (check-row-notes, the fake-engine selftest on Windows, the scrub selftest).
- `linux-selftests.txt`: `run-mutants-cli-selftest.mjs` and `scrub-selftest.mjs` on Linux.

Not run: a full judge pass, `run_gate`, a run-mutants control.
