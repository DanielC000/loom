# Predictions for the round 29 mutants (written before any mutant leg ran)

Each line: the mutant, the scenario or scenarios I expect to fail it, and the check I expect to fail. A survivor is recorded in `gaps-round4.tsv` after a try.

- m6517 (the batch lands in the order given): killed by `merge-batch-lands-each-branchs-own-commits-contiguously-in-order-of-the-earliest-author-date`, the check on main's subject order (the branches were handed over latest first, so the given order is sortC, sortA-1, sortA-2, sortB).
- m6518 (both empty-commit checks removed): killed by the drop-event checks of `merge-batch-drops-a-multi-commit-branch-whole-...` and `merge-batch-drops-a-stale-branch-...`, if the empty cherry-pick then lands as an empty commit or is refused for another reason; if git's own commit refuses an empty stage with a different message the kill is by the reason text. Uncertain which: this host's git decides.
- m6519 (the batch gate's retry is handed no failing-file list): killed by the pass-after-retry scenario (no retry runs, the batch is refused), the fail-after-retry scenario (no retriedFile), the resume pair, and the passing-retry forfeit scenario; also by the decline scenario, whose reason becomes no-fail-tier-match instead of unparseable-name.
- m6520 (the retry always recorded as passed): killed by the fail-after-retry scenario only (retryPassed false is read on the answer, gate_status and the row); the other scenarios' retries do pass.
- m6521 (a failed resumed step merged in as passed): killed by `merge-batch-lands-nothing-when-the-step-resumed-after-a-passing-retry-fails` (the batch would land).
- m6522 (batchLanded always true on a batch pass): killed by both forfeit scenarios (batchLanded false is read); no other scenario reads a false.
- m6523 (the respawn counts ahead-commits from the branch's bare name): killed by `respawn-onto-a-branch-with-unmerged-work-keeps-it-when-a-tag-named-like-the-branch-points-at-main`: the tag at main makes the count 0 and the worktree is reset to main, so the file and HEAD checks fail.
- m6524 (the boot sweep scans HEAD): expected killed by `boot-sweep-finalizes-...`: the stray branch contains both trailer commits (it was cut from main after the first), so the sweep would finalize the stray-landed worker too, and the retention checks fail. If the sweep has another scan that still pins the mainline, this survives.
- m6525 (control): green on all ten scenarios.
