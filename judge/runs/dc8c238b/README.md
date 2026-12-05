# dc8c238b: the judge refuses and scrubs another machine's address, and its ssh calls are quiet

Every log below was produced at judge source commit `1bab063b62d62bed043458908eec5e166fd27873` (each names it on a `JUDGE-SOURCE-SHA=` line, or `sourceTip=` in the provenance file). Host: Windows 11, node 22. Every long run was admitted by `gated-run` (RAM ≥ 2621440 KB, or 524288 KB with `--remote`), and the logs are its scrubbed output. Linux ran only on the judgebox leg.

What changed: `JUDGE_SCRUB_EXTRA_HOSTS` (filled from `ssh -G` by `gated-run --remote`, `scrub-log --remote`, `collect --remote`) scrubs and refuses another machine's address; any line carrying ssh's known-hosts warning is refused whatever address it names; every judge ssh call passes `-o LogLevel=ERROR`. The laptop's address is in none of these files.

| File | What it shows |
|---|---|
| `selftest-scrub.txt` | `judge/tools/scrub-selftest.mjs`: 281 PASS, 0 FAIL. Includes every chokepoint driven with RFC 5737 `192.0.2.7`: `scrubHome`, `scrubChecked`, live lines, `scrubOwnOutput` (run.mjs), `pipeScrubbed` (run-chunk), the real run.mjs / run-chunk / run-mutants writers, `scrub-log` and `scrub-log --remote` (with a stand-in `ssh -G`), loopback / any-address / documentation / private-range literals NOT refused, the `ls -l` owner-column pin, and mutants m4953-m4957 |
| `selftest-gated-run.txt` | `judge/tools/gated-run-selftest.mjs`: 48 PASS, 0 FAIL. `--remote` derivation (ok, alias echoed, `ssh -G` failing refuses), `-o LogLevel=ERROR` on both probes, gated-run scrubbing the address and refusing the warning (exit 211) |
| `selftest-ci.txt` | `judge/ci/selftest.mjs`: 142 PASS, 0 FAIL. `check-public`, `collect --remote`, and every ssh call of `ssh-run` carrying `-o LogLevel=ERROR` |
| `mutants.txt` | m4958-m4966 on throwaway copies, each run against the selftest that owns it; every one goes red. The one `<-- NOT RED` line is m4963 against `gated-run-selftest.mjs`, which does not test `scrub-log` (the harness runs it too); the same mutant is red in `scrub-selftest.mjs` on the next line. No mutants list was given, so the ids come from the reserved range m4953-m4969 and never enter `judge/mutants/` |
| `control-no-loglevel-refused.txt` | Control: a real ssh to judgebox with a FRESH known_hosts file and no `LogLevel=ERROR`. ssh prints its warning; gated-run refuses it (exit 211, `SCRUB-REFUSED`, no address and no warning in the log). The `EXIT=0` line is the ssh command's own |
| `box-leg-ssh-run-fresh-known-hosts.txt` | The real leg: `gated-run --remote judgebox -- ssh-run`, one scenario, ssh through a stand-in that adds a fresh known_hosts file (`UserKnownHostsFile`, `GlobalKnownHostsFile=/dev/null`, `StrictHostKeyChecking=accept-new`), no `JUDGE_SCRUB_EXTRA_HOSTS` set. The full gated-run log is 16559 lines, mostly the box's build output, and is not committed: this is an excerpt plus counts computed on the whole log (0 lines with the address, 0 with the warning, 0 refusals) |
| `box-leg-scenario-log.txt`, `box-leg-provenance.txt` | The box's own scenario log and provenance for that leg, collected with `collect --remote judgebox` (exit 0) |
| `local-run-mjs-3-scenarios.txt` | Regression: `run.mjs` (its output goes through `scrubOwnOutput`) on three scenarios on this host, 3/3 green |

Not covered:
- `run-chunk.mjs` was exercised only through the selftest's stand-in tree, not a real chunk.
- Linux was run only for the one-scenario box leg.
- No Windows run of `ssh-run` itself: the stand-in ssh avoids the real known_hosts but is still the real `ssh.exe`.
- A bare private-range address pattern was deliberately not added: 25 committed fixture and log literals would trip it, and a refusal ends a whole gated-run leg.
- A box user's bare name on a WSL host is card 26ff2ea5.

Round 2 (a destination that is itself an address, a malformed host list, address boundaries, can-fail controls): `round2/README.md`.
