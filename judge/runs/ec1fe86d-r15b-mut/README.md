# ec1fe86d round 15b collect: scenarios, linux repeat, mutants (tip 7f775b0ed)

Three hosted runs on the R15b+R15c tip (`sourceTip` 7f775b0eda62b0e3821a346e9063480d0cdfd018 in every job's provenance). The three snapshots are named below; each was collected with `judge/ci/collect.mjs --snapshot` and its tree and planned jobs checked.

| Evidence | Hosted run | Snapshot | Folder |
|---|---|---|---|
| 6 scenarios, linux + windows | 50494441381 | c1ad0c0ddc73c0cd12d8ab04db8b9ad0a0244407 | `../ec1fe86d-r15b-scn/` |
| keys scenario, linux repeat (the same 6 scenarios) | 50494439999 | 334672f7ab80e505b18b6fc18e673a1e1e5d8dca | `../ec1fe86d-r15b-scn2/` |
| mutants m8691-m8698, m8755, m8756 + control m00, both OSes | 50494439761 | c6b07c6da8e152f7bccc3ca125397e8f95d71855 | this folder |

## Re-homing (this folder only)
collect.mjs refuses the natural destination of the mutant logs (74 files over 200 characters). They were collected into an untracked scratch folder, then copied byte-for-byte to `<os>/<mutant>/` under short names: `run.txt` (the mutant runner's verdict line), `mutant-log.txt` (the scenario's own output at the kill), `report.json`, `provenance.txt`, `failure-N.txt` (kept failure logs). `MAP.tsv` lists every file: new path, sha256 of the bytes, original name. `SUMMARY.txt` is collect's own output for the whole run, unedited.

## Verdicts

### 1. Scenarios: all 6 green on both OSes
`6/6 scenarios green, 32 checks, 0 skipped, 0 engines outlived a stop, 0 engines stuck` on linux (`../ec1fe86d-r15b-scn/judge-linux-scenarios/linux-scenarios.txt:616`), windows (`.../judge-windows-scenarios/windows-scenarios.txt:616`) and the linux repeat (`../ec1fe86d-r15b-scn2/judge-linux-scenarios/linux-scenarios.txt:616`). Per-scenario PASS lines are 607-612 in each (keys 607, flush 608, dev addendum 609 and 610, settle notices 611 and 612). No red. The WSL live lines 243 and 380 are SKIP by design (not WSL / not Windows), not part of these six.

### 2. Keys scenario, unmutated passes on a correct daemon (byte-position ordering)
Linux, this round: 8 unmutated passes. Two full-scenario passes (scn line 607, scn2 line 607) plus the six unmutated confirmation runs of m8695, m8696 and m8697, each `survived` twice (`linux/m8695/report.json`, `linux/m8696/report.json`, `linux/m8697/report.json`). Windows, this round: 1 scenario pass (line 607) plus the same six confirmation runs. The R15c local Windows passes and earlier Linux rule-3 re-runs recorded in `../ec1fe86d-r15c/README.md` are in addition and are not recounted here. No unmutated run of the keys scenario failed on either OS, which the hosted r15 logs did (m8695 UNMUTATED-RED, m8697 UNCONFIRMED, from the chunk-index versus event-index race). That is the R15c fix working on Linux: the ordering is read by byte position in the joined boot stdin.
What this does not show: eight passes bound the flake rate loosely (a 1-in-5 flake would still pass eight times about 17% of the time); the proof the race is gone is the logic (byte position cannot depend on how the daemon coalesces writes), not the count.

### 3. Mutants: all ten killed by an assertion on both OSes, all rule-3 confirmed
Each report has `firstPass: killed`, `confirmation.status: confirmed`, two mutated runs of class `assertion` and two unmutated runs `survived`. The control m00 is green on both OSes (`linux/m00/run.txt:2`, `windows/m00/run.txt:2`). The failing check is an assertion on the observed behaviour in every case; none is a `(setup)` or premise check and none has class `error`. The `x` lines are in each `mutant-log.txt`.

| Mutant | Failing check (mutant-log.txt line 4, and 5 where a second check fails) | linux | windows |
|---|---|---|---|
| m8691 Lead without LOOM_DEV gets the addendum | the fresh Lead's first turn carries the resume doc block and the addendum the expected number of times, expected [true,0] got [true,1] | killed | killed |
| m8692 Lead under LOOM_DEV loses the addendum | same check, expected [true,1] got [true,0] | killed | killed |
| m8693 flush on a clean composer presses Enter | flush answers exactly composer-empty, resumable, no earlier flush attributed (line 4) | killed | killed |
| m8694 flush presses Enter and still answers composer-empty | before the anchor the engine got only the message's own opening (line 4) | killed | killed |
| m8695 lone Esc frees the draft | esc: key, then Ctrl-C byte, then the message once, expected [1,true,true,true] got [0,true,true,false] | killed | killed |
| m8696 arrow key frees the draft | arrow: same check and values | killed | killed |
| m8697 newline in a bracketed paste frees the draft | paste: a message behind the draft is not delivered at once and waits once in the worker queue, expected [false,1] got [true,0] (line 4); the key-order check also fails, [0,true,true,false] (line 5) | killed | killed |
| m8698 settle notice goes to the starting session | the successor is handed [loom:merge-done] once and no other settle notice, none queued for the dead predecessor, expected [1,0,0] (line 4) | killed | killed |
| m8755 settle notice enqueued twice | same check, killed by the count in the first slot | killed | killed |
| m8756 flush reasserts the paste boundary and still answers composer-empty | before the anchor the engine got only the message's own opening: an optional paste start and plain text, no paste end, no second marker, no Enter (line 4) | killed | killed |

- **m8756 on Linux, the open verdict: KILLED, rule-3 confirmed.** Both mutated runs fail the pre-anchor check (`linux/m8756/report.json`, `mutant-log.txt:4`) and both unmutated runs survive. The check text ends with the bytes it observed before the anchor: `ESC[200~ ESC[201~ ESC[200~[loom:from-manager]\n`, i.e. a leading paste start and end (the reasserted boundary) ahead of the message's own opening. Windows is killed at the same check with the same observed bytes (`windows/m8756/mutant-log.txt:4`). The earlier local Windows survival (judgeDirty true) and the ConPTY limit recorded for R15b are superseded: whether the empty pair reaches the engine on Windows depends on the host.
- **m8697 is a real kill now.** Both OSes fail on the paste check's own assertion (waiting in the worker queue), not on a setup line, and both mutated runs fail at the same check, so the earlier UNCONFIRMED race (two runs dying at different arms) is gone.
- **m8694 and m8756 die at the same check.** They are different mutants of the same site family; each has its own unmutated survivals and both fail the same slice, so this round does not separate them by check text. The kills are valid; the pair is not independent evidence for the slice.
- **m8698 and m8755 die at the same check, but on different values.** The check prints the three counts it compares: m8755 (two enqueues) got [2,0,0] and m8698 (wrong recipient) got [0,0,1], identically on both OSes (`mutant-log.txt:4`), so each is killed by its own slot.

## Not covered here
This round only collects and reads logs; no scenario, mutant or build was run on this host, and no merged-tree run or trial-check was done. Where a mutant is a one-line edit of the daemon under test, the harness (not this README) defines which daemon that is.
