# Card 0a592654, fix round 5 (final)

## What changed
- `judge/scenarios/merge-quarantine.mjs`: the batch settle note's candidate order is now asserted as the INPUT order only ([a, b]); the fast-forward scenario no longer accepts the reversed order. The commit-raise scenario now asserts, in order, that the first candidate (a) carries the killed-commit reason and the second (b) carries the abort reason plus the not-started tail. One comment says the answered branch's verdict assertions cover what the build_gate event read covers when pending.
- `judge/mutants/mutants.mjs`: two registered mutants.
  - `m3531-batch-settle-note-lists-candidates-reversed` (the reviewer's throwaway, `.reverse()` before the `.map` in the reference's `fallbackList`), filter `merge-quarantine-batch-raise`.
  - `m3534-batch-settle-note-swaps-the-candidates-reasons` (each candidate gets the other's reason; same unique find line), filter `merge-quarantine-batch-candidate-commit-raise`.
- Forward merge of `rust-port` (tip `fd13e801`, includes card 58719103) into the branch: no conflict. `TRACEABILITY.md` and `b1-tests.tsv` regenerate unchanged (`build-matrix --check`, `map-b1 --check`); `row-notes-anchor.json` holds every key of both sides (64 keys, none missing).
- No solo-path file and nothing under `packages/` changed (`git diff --name-only HEAD~1 HEAD -- packages` is empty), so WSL was not run.

## Ran (Windows, TS reference daemon, merged tip `80ddd4ac`)
- `01-windows-family.txt`: `--filter merge-quarantine`: 61/61 scenarios green, 571 checks. Both batch scenarios went pending (visible in the log).
- `02-windows-mutants.txt`, `mutants-win/` (`--log-dir`): `m234`, `m3521`, `m3522`, `m3531`, `m3534`: 5/5 killed, rule-3 confirmed (m3531 and m3534 each killed by the named batch scenario's order/reason assertion).
- `03-static-checks.txt`: check-row-notes, map-b1 --check, build-matrix --check, `--check-finds` (every find matches once), the mutant/verdict selftests, the EOL guard, the privacy grep.
- RAM: free KB (raw) is the first line of each run log; each run was gated at >= 2621440 in the same command.

## NOT covered
- WSL (batch scenarios skip there on git 2.34; no solo-path change). Every run is against the TS reference (reference commit named in each log); the Rust daemon was not exercised. No full judge, no `run_gate`.
- m3534's swap is a no-op for the fast-forward scenario (both reasons equal there); it is only killed by the commit-raise scenario, which is its filter.

## Hand-scrub (card 63911d3c)
The owner's OS-user name had been written as a literal in 03-static-checks.txt line 59 (the privacy grep result line), as a privacy-grep pattern (added in commit effe30d3). It was replaced in place with `<owner-os-user-name>` by a byte-level substitution inside that result line, so a result line did change: its matched-pattern text now carries the placeholder. Its counts were not edited and not re-run, and the counts that include quotes of the pattern may no longer reproduce.
The committed history still holds the original literal. History is not rewritten; the owner decision on history is request a0cff381.
