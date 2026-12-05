# Card 0a592654, fix round 4

## What changed
Only the batch pending branch of `judge/scenarios/merge-quarantine.mjs` (`batchRaiseChecks` and its two call sites), `judge/mutants/mutants.mjs` (two new mutants), one traceability row and the notes of round 3. No solo-path file changed, so the four solo scenarios were not re-run on WSL (`git diff --name-only rust-port...HEAD -- judge packages` lists none of what they depend on beyond round 3's files).

## The pending batch branch now asserts the manager's settle note
When a batch goes `pending`, the reference enqueues one note to the manager when it settles (`onSettledAfterPending`, `packages/daemon/src/sessions/service.ts:25903-25972`; the generic wording is at `25968`). The scenarios read it from the manager's prompts (`c.promptsOf`) and match it by op id:
- `merge-quarantine-batch-raise`: the note starts with the whole expected head `[loom:merge-batch-failed] merge_batch [op <pending op id>] landed nothing via the batch path (<the fast-forward reason: "canonical main may already be at <target>" ...>) — 0 candidate(s) routed ...; 2 candidate(s) NOT started — ... Per-candidate reasons: worker <id8>: <reason + " (batch cancelled — not started)", clipped at 220 chars>; worker <id8>: ...` for both candidates (either order).
- `merge-quarantine-batch-candidate-commit-raise`: the note's reason is the candidate's unconfirmed tree-kill abort reason, two candidates are NOT started, exactly one listed reason names the killed commit (`loom/<branch>: commit failed landing <sha7> — its git process tree could not be confirmed dead ...`) and the other carries the abort reason plus `(batch cancelled — not started)`; the two listed ids are the two candidates'.
- The gate-level `gate_status` assertion stays (outcome, skip reason, reason, counts), but it is the gate's verdict and says nothing about the quarantine, so it is no longer the only check.
- In the fast-forward scenario the batch gate ran, so a `build_gate` event carrying the batch op id exists. It is read with `GET /api/orchestration/events?managerId=<manager>` (the route returns `[]` with neither `managerId` nor `kinds`, `gateway/server.ts:1401-1411`) and asserted: `passed:true`, `batched:true`, `branchCount:2`, `opId` equal to the pending op's (`evtBatch`, `service.ts:24867`; the event at `25277`). The all-dropped scenario runs no gate, so no such event applies there.
- Each batch scenario prints a line `> <scenario id>: the batch merge_batch call went pending (op ...)` or `answered with its verdict` to the run log, so which branch ran is visible in `01-windows-family.txt`. When the call answers, the old full assertions on its verdict still run.

Round 3's note and the batch-pending description in its README were corrected in place (false absence claim about batch op ids in events; the Rust REST route sentence; reference line numbers: `server.ts:7280`, `service.ts:28616`, `1501`/`25264`, `26066`). The traceability row of `batch-merge-quarantined-not-cached.mjs` (`b1-review.tsv`, `b1-tests.tsv` regenerated with `map-b1`) now says what the scenario reads.

## Mutants (Windows, `--log-dir`, `02-windows-mutants.txt`, `mutants-win/`)
`m234`, `m244`, `m267`, plus two new registered mutants whose exact finds are in `judge/mutants/mutants.mjs`:
- `m3521-batch-quarantine-fallback-reason-is-generic` (the ff-quarantine per-candidate reason replaced by a generic one),
- `m3522-batch-not-started-candidate-reported-started` (a not-started candidate reported `started: true`).
Result: 5/5 killed, rule-3 confirmed (2/2 on the same label mutated, 2/2 green unmutated). Both batch scenarios went pending on Windows in these runs. These ran at tip `7bb74987`; the only scenario change after it is the added `console.log` line.

## Evidence
- `01-windows-family.txt`: `--filter merge-quarantine`, all scenarios green, the first line has the free RAM (raw KB) and the tip.
- Static checks and the EOL guard: `03-static-checks.txt`.

## NOT covered (named gaps)
- WSL: the two batch scenarios skip there (git 2.34), so the batch pending path ran on Windows only; solo scenarios were not re-run on WSL this round (no solo-path file changed).
- Every run is against the TypeScript reference daemon (no `JUDGE_DAEMON_CMD`; each log's first line names the reference commit `7166e73f`). The Rust implementation was not exercised.
- The settle note's text outside the asserted head (the attribution and build-stamp suffix) is not asserted.
- No full judge, no `run_gate`.

## Privacy
Checked with a NUL-stripped grep (see `03-static-checks.txt`).

## Hand-scrub (card 63911d3c)
The owner's OS-user name had been written as a literal in 03-static-checks.txt line 191 (the privacy grep result line), as a privacy-grep pattern (added in commit effe30d3). It was replaced in place with `<owner-os-user-name>` by a byte-level substitution inside that result line, so a result line did change: its matched-pattern text now carries the placeholder. Its counts were not edited and not re-run, and the count on line 192 (`hits for the name in r4 files: 1`) no longer reproduces, because the literal it counted is gone.
The committed history still holds the original literal. History is not rewritten; the owner decision on history is request a0cff381.
