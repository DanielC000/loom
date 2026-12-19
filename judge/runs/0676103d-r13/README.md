# Card 0676103d round 13 (fs-git round file `b1-fsgit-round18.tsv`): run logs

Every log went through `judge/tools/gated-run.mjs`; box legs used `--remote judgebox`. Tips are full commits of this branch (`loom/79193176150c`).

| log | what | tip |
|---|---|---|
| 01 | SURVIVOR ON AN ARCHIVING EXIT PATH, superseded by the parked-worker scenario (logs 13-18). Windows, m4062 (the stop-time snapshot's live filter removed) survived a scenario that exited a session, appended to its transcript and stopped the daemon: that exit archives the row and takes it off the stop's walk, so it proved nothing about a row that stays listed. Mutant ids were renumbered after this log: its `m4066-...hides-the-lead-docs` is today's m4067, and its `m4062` is today's m4062 with a different scenario filter. | 5ba8d9e22b34b062522b2011861738c59e61aa36 |
| 02, 03 | Windows probes on a DIRTY tree (scenario edits not committed): a plain session's exit with code 1, then a worker's exit with crash recovery off, both leave GET /api/sessions. Probes, not kill evidence; they were over-read as "every exit", and the parked worker and a manager with live workers are exits that stay listed. | 5ba8d9e + uncommitted edits |
| 04 | Windows, the round 18 scenario, green (5 checks). | d56caabfbf93ae42aa6bdceea61473d26314eff8 |
| 05 | Windows, m4065, m4066, m4067 each killed (rule 3 confirmed, by assertion, at a clean tip), control m4068 green. | d56caabfbf93ae42aa6bdceea61473d26314eff8 |
| 06, 07 | Linux (judgebox), the round 18 scenario, green (5 checks); 06 is the gated-run log, 07 the box log. It is the Linux control: the scenario is green on the unmutated daemon. | d56caabfbf93ae42aa6bdceea61473d26314eff8 |
| 08 | Linux, the box's own identity control, green. | 65943d77b059bfb6823d95bed7d61087f01b7657 |
| 09, 10, 11 | Linux, m4065, m4066, m4067 each killed (rule 3 confirmed). | 65943d77b059bfb6823d95bed7d61087f01b7657 |
| 12 | The gated-run log of the Linux mutants leg. | 65943d77b059bfb6823d95bed7d61087f01b7657 |
| 13 | Windows, the parked-worker scenario (`graceful-stop-leaves-the-archive-of-a-parked-worker-that-already-exited-as-its-exit-wrote-it`), green (5 checks). PRE-COMMIT RUN: it started (RAM-GATE line, about 18:41:12Z) before 3070a83c8 was committed (18:42:22Z), so its tree is not pinned to a commit. The committed-tip Windows green of this scenario is log 14's m4068 control (filter: both round 18 scenarios, started about 18:44:07Z, after the commit). | uncommitted tree, then 3070a83c8cb3d48237734de4c19f7c4e11b1ad86 |
| 14 | Windows, m4062 killed by assertion (rule 3 confirmed; check `(stop) the parked worker's archive is still the one its exit wrote`), control m4068 green. | 3070a83c8cb3d48237734de4c19f7c4e11b1ad86 |
| 15 | Linux (judgebox), the parked-worker scenario, green (5 checks); the Linux control. | 3070a83c8cb3d48237734de4c19f7c4e11b1ad86 |
| 16, 17, 18 | Linux, m4062 killed by the same check (rule 3 confirmed), the box's identity control green, and the gated-run log. | 3070a83c8cb3d48237734de4c19f7c4e11b1ad86 |

`65943d7` differs from `d56caab` only in `judge/traceability`, `judge/TRACEABILITY.md` and these logs: no scenario, mutant or daemon file changed between them.

Honest limits:

- A first Linux mutants attempt passed ids without a `*` ("no mutant matches"), ran nothing and left a run folder on the box; it was removed by exact path. No log of it is kept.
- The `--mutants` leg's own control is the box's `m00` over the selected mutants' filters; m4068 itself ran on Windows only (05). Its Linux equivalent is log 06/07.
- `run-mutants.mjs --check-finds` over the WHOLE registry reports non-unique finds for mutants of other rounds on this branch's built dist; the four mutants of this round were checked alone (`--only m4065,m4066,m4067,m4068 --check-finds`: every find matches exactly once). Not investigated further here.
- The round 18 scenario is an addition beyond the TS test: no TS line asserts the sweep's behaviour around a failed copy (L164 asserts a clean Lead home reports zero errors, which only the boot's summary object shows).
- Item 1 (marker second write, L123), item 3 (L90) and the L164 count are dispositioned Not asserted with a reason in the round file; none was built. Item 2 (L89) is built on a parked worker and asserted (logs 13-18); the manager-with-live-workers exit was not needed.
- Process slip, disclosed: once a one-word `sed -i` edit was made on the scenario (`FAKE:EXIT 0` to `1`) instead of the Edit tool; the edit was later overwritten by a full rewrite of the file. Three files were also written with the Write tool as new files and then put right with the EOL guard's own `--fix`, which does not touch the index.
