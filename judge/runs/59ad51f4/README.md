# 59ad51f4: collect's NOT RUN headers key on the job kind

Every `.txt` here is a full, unedited `judge/tools/gated-run.mjs` log (ssh legs with `--remote judgebox`). Tip = `ceb4ae4fe` code (the later commits only add logs); parent = `a036fe4eb`, the commit before the fix.

| log | tree | what | result |
|---|---|---|---|
| `box-tip-*` | tip | selftest, modes-selftest, confirm-selftest on judgebox (Linux) | selftest 0 FAIL; modes-selftest 2 FAIL (pre-existing); confirm-selftest 1 FAIL (pre-existing) |
| `box-parent-*` | parent | same three | same failures: the reds exist without this change |
| `box-m6241..m6244-modes-selftest` | tip + one mutant of `collect.mjs` | modes-selftest | each has 3 FAIL: the 2 pre-existing plus the one row named below |
| `win-tip-*` | tip | the three selftests on the Windows host | see the SUMMARY lines in each log |

Mutants (edited in `judge/ci/collect.mjs` on a box copy only, restored afterwards; the ids are labels, no `judge/mutants` entry):
- m6241: scenarios rule back to the name regex only. Killed by "a mutant job whose id ends in -scenarios does not get the daemonChecks NOT RUN header".
- m6242: scenarios rule ignores a recorded `scenarios` kind. Killed by "a scenarios-kind job whose recorded name does not match still gets the daemonChecks NOT RUN header".
- m6243: name fallback removed. Killed by the existing "provenance records no job: SUMMARY says the daemon checks were NOT run".
- m6244: cargo rule back to the name regex only. Killed by "a mutant job whose id ends in -cargo does not get the cargoChecks NOT RUN header".
The green control is `box-tip-modes-selftest.txt` (those three rows PASS).

Pre-existing reds, not fixed here (red at the parent, see `box-parent-*`):
- modes-selftest `corpus: every id is accepted as a scenarios request` and `corpus: a request of the 48 longest ids...`: scenario ids from round 25 containing `+` (`json+tmp`, landed in fefcbda20); routed to the mapping lane.
- confirm-selftest `git ignores the baseline copy path`: gets its own card.

An earlier version of this folder held filtered-tail logs (`box-m*.txt`, `box-final.txt`, ...). They were edited evidence, cited by nothing landed, and are replaced by the full logs above.
