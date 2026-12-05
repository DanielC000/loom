# dc8c238b round 2

Round 1's logs sit one folder up and are unchanged. Everything here ran at judge source commit `6e936d0d6303ca9a10410eed5b303d683679ee19` (its code is that of `32c7f77bd`, which only added evidence files), except `mutants.txt`, which ran at `32c7f77bd` from an uncommitted scratch copy of the harness that `mutate-harness.txt` reproduces exactly; each log names the sha on a `JUDGE-SOURCE-SHA=` line unless its whole output was withheld. Host: Windows 11, node 22; Linux only on the judgebox leg. Every long run was admitted by `gated-run` (RAM ≥ 2621440 KB, 524288 KB with `--remote`).

What round 2 fixed: a destination that is itself an IP address or a dotted name is scrubbed as given (`ssh -G` echoes it back; only a bare dotless alias adds nothing); derive / fail / merge is one helper, `remoteHosts` in `judge/lib/ssh.mjs`, used by gated-run, scrub-log and collect; a malformed `JUDGE_SCRUB_EXTRA_HOSTS` refuses with exit 2; an IPv4 address is bounded by digits and dots only (`kh_<address>` is caught; IPv6: hex digits and colons, spelling-exact, recorded in `scrub.mjs` and `LINUX-LEG.md`); the refusal marker names what survived by category; the mutant-log import is `scrubCapturedLog`.

A consequence worth knowing: because the bytes are also read at an odd offset in byte-swapped views, a leak check can read a text that ENDS in `<address>0` as ending in `<address>`; that over-refuses a line ending in a longer number, never under-refuses. The same views drop the FIRST byte at offset 1, so a text that STARTS with `1<address>` or `5.<address>` can also be read as starting with the bare address and refused. Both are refuse-only effects.

Round 3 (`../round3/README.md`) re-records control B with a known_hosts file whose entry count is recorded; this folder's control-b row is superseded by it.

| File | What it shows |
|---|---|
| `selftest-scrub.txt` | 292 PASS, 0 FAIL |
| `selftest-gated-run.txt` | 50 PASS, 0 FAIL |
| `selftest-ci.txt` | 144 PASS, 0 FAIL |
| `mutants.txt`, `mutate-harness.txt` | m4958-m4967 on throwaway copies; `mutate-harness.txt` is the committed harness with every definition (find → replace, the test files each must turn red); run it as `node mutate-harness.mjs <repo root>`. m4953-m4957, m4968, m4969 are inline in `judge/tools/scrub-selftest.mjs`. Every mutant goes red. Correction to round 1: `gated-run-selftest.mjs` does test `scrub-log` (scrubbing and refusal), just not `--remote`; m4963 (`--remote` ignored) is red in `scrub-selftest.mjs`, where `--remote` is tested, and the harness now lists only that file for it |
| `control-a-loglevel-dropped.txt` | Control, can fail: `ssh-run --gc` with `LogLevel=ERROR` stripped, fresh known_hosts (0 entries), `JUDGE_SCRUB_EXTRA_HOSTS` NOT set and no `--remote`. gated-run refused it: exit 211, `SCRUB-REFUSED: ssh's known-hosts warning survived scrubbing`. With no host configured the refusal can only come from the warning pattern. The `EXIT=0` line is ssh-run's own |
| `control-b-loglevel-kept.txt` | The same call with the flag kept: clean, exit 0. Its known_hosts was not recorded as empty here; `../round3/control-b-loglevel-kept.txt` and `../round3/stand-in-calls.txt` are the recorded re-run (entries-before=0) and are the log to cite |
| `box-leg-ssh-run-fresh-known-hosts.txt`, `box-leg-scenario-log.txt`, `box-leg-provenance.txt` | The real leg, `gated-run --remote judgebox -- ssh-run`, one scenario; `JUDGE_SCRUB_EXTRA_HOSTS` NOT set (derived). 0 address lines, 0 warning lines, 0 refusals in the 16572-line log (excerpt + counts committed) and `collect --remote judgebox` exit 0. `stand-in-calls.txt` shows why this leg could have failed: the `ssh -G` and `$HOME` probes use their own known_hosts file, and ssh-run's file held 0 entries before its first call |
| `ssh-fresh-known-hosts.txt` | The ssh stand-in (`LOOM_SSH_RUN_STUB`, a node script; commit it as `.mjs` to use it): the real ssh with a fresh known_hosts, a separate file for the probes, a call log, and `DROP_LOGLEVEL=1` for control A |
| `local-run-mjs-3-scenarios.txt` | Regression: `run.mjs` on three scenarios, 3/3 green |

Not covered: `run-chunk.mjs` only through the selftest's stand-in tree; `gated-run --remote <address>` live (that would put the address on a command line; the echo rule is covered by `ssh -G` stand-ins); IPv6 spellings are not normalised.
