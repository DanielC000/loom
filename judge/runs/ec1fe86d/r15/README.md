> Superseded in part by ../../ec1fe86d-r15b/README.md (rows 3, 5, 6, 7 and the row 2/4 claims); read that first.

# ec1fe86d round 15 run records (pty B1, round file b1-pty-round17.tsv)

`ls judge/traceability/b1-pty-round*.tsv` showed rounds 1 to 16, so this round's file is `b1-pty-round17.tsv`. Scenarios are `scenarios/b1-pty-r17-*.mjs`, mutants `mutants/pty-r17-mutants.mjs` (ids m8687-m8698, control m8699).

## Rows (5 asserted, 2 reasoned)
- prompt-stale-banner (the 11-card banner, the 10-card boundary, a conditional claim, a code-span claim, a worker kickoff), platform-lead-dev-addendum-spawn (section d, with and without LOOM_DEV), worker-flush-composer (section 1, the clean composer, ordered against a following message's arrival), pty-composer-dirty (lone Esc, arrow key, multi-line paste, each released only by Ctrl-C), pending-op-settle-lineage (cases A and B).
- Reasoned, not built: pty-resume-kickoff-recapture (no judge seam leaves the one drained message's hook unconfirmed), document-conversion-spawn (a stdio mount the fake engine's boot log does not keep; the grep is in the row's note). Neither counts toward the five.
- The NIT of round 14 (a duplicate `BASE.test(bTurn)` in the concurrent-Leads row 4 scenario) is dropped. The second NIT (`=(file` at b1-pty-r15-vault-lint.mjs:13) does not exist in the tree: that line reads `= (file`, and `grep -n "=(" ` over the file finds nothing.
- 9b8897e5 (run-mutants package-dir asset mutants) has not landed on rust-port (`git log --oneline | grep 9b8897e5` is empty), so round 14's hand-run vault-lint mutants stay as recorded.

## Mutants (`mutants/`)
All twelve were killed by an assertion and rule-3 confirmed on this host (Windows, local, `gated-run` with the RAM gate), the control m8699 is green (`m8699-run.txt`). Each log is one `run-mutants` call; the report json beside it names the judge commit it ran at.
- m8687 `>` to `>=` on the card threshold: the 10-card boundary check. m8688 the conditional veto removed, m8689 the code-span strip removed, m8690 the worker exemption removed: the banner scenario's own checks for those controls.
- m8691 the dev addendum on every install: the without-LOOM_DEV scenario. m8692 never: the LOOM_DEV=1 scenario.
- m8693 the clean-composer refusal skipped: the answer check. m8694 a bare Enter written and composer-empty still answered: the bytes-before-the-anchor check only (`expected "" got "\r"`).
- m8695 a lone Esc frees the draft, m8696 any CSI/SS3 sequence frees it, m8697 a newline inside a paste frees it: the three arms of the keys scenario (m8697 by the held-and-queued check of the paste arm).
- m8698 the settle target is the originating session: the merge-done scenario's count check. Its FIRST run (`m8698-first-*`) ended by a thrown wait timeout, not an assertion, so it did not count; the wait was then made soft (the count check re-asserts the fact) and the rerun killed it by assertion. The first run's logs stay as written.
- Equivalent or surviving mutants: none.

## Linux leg
Not run: both attempts on the box (`linux-leg1b-run.txt`, `linux-leg1c-run.txt`) ended `box busy: no build slot` (exit 3) at the `--max-wait` bound, the box's load average being about 10 on 12 cores. Linux is a NAMED GAP for these scenarios and mutants; `windows/request-scenarios.json` and `windows/request-mutants.json` ask for both OSes through the GitHub runner path, validated with `judge/ci/plan.mjs --request`, not pushed. A first attempt that was cut by the 600 s call limit left no log and is not cited.
