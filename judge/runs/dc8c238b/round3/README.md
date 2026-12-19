# dc8c238b round 3

Rounds 1 and 2 are unchanged beside this folder (round 2's README gained a pointer and two corrections, and its control-b row now points here). Everything here ran at judge source commit `dd4153b14d639f6003e823eb8b1527686e648363`; each log names it on a `JUDGE-SOURCE-SHA=` line. Host: Windows 11, node 22. Every run was admitted by `gated-run` (RAM ≥ 2621440 KB).

What round 3 changed: a derived hostname with one trailing dot (`ssh -G` keeps it for a fully qualified name) is used without it, and `remoteHosts` returns null (exit 2) for a derived value that is still no IP address or host name, so nothing derived is dropped silently when gated-run reads the list back; an all-numeric token that is no IP address (`192.0.2.999`, `1.2.3`) and a `0x`-prefixed token are malformed entries; the standalone `check-public` refuses a malformed list (exit 2) like gated-run, scrub-log and collect; LINUX-LEG.md states all of it.

| File | What it shows |
|---|---|
| `selftest-scrub.txt`, `selftest-gated-run.txt`, `selftest-ci.txt` | 298, 52 and 145 PASS, 0 FAIL |
| `mutants.txt`, `mutate-harness.txt` | The harness (all mutants, m4958-m5053) and the run of the three new ones: m5050 (trailing dot kept), m5051 (an invalid derived host dropped silently), m5053 (check-public CLI skips the malformed check); each goes red. m5052 (numeric non-IP token accepted) and m5054 (`0x` token accepted) are inline in `judge/tools/scrub-selftest.mjs` and red there. m5050-m5054 are the reserved range for this round |
| `control-b-loglevel-kept.txt`, `stand-in-calls.txt` | Control B re-run: `ssh-run --gc` with the flag kept, through the round-2 stand-in with a NEW known_hosts file; `stand-in-calls.txt` records `entries-before=0` for it, so the clean result is one a missing flag would have turned into a refusal (control A of round 2 is that case). `JUDGE_SCRUB_EXTRA_HOSTS` was not set |

Not covered: the regression `run.mjs` leg and the judgebox leg were not repeated: this round touches no output path they exercise beyond the selftests above.
