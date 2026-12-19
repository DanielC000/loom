# Box rerun of m504 after it was pointed at the spawn-time live-holder check (card 0b924c43)

judgebox, source tip 9c5f96ea488e49f5cea0de3acc9bc0135099298d (tree a5a5c04ed7b1202997db0a6f80026a70a536f47b), `ssh-run --mutants m504-seq-live-worker-claim-ignored`. m504 is killed and rule-3 confirmed by seq-session-lifecycle, with the m00 control green.

- Only `*-report.json` carries a verdict.
- The `*-failure-*.txt` dumps are NOT attributed to the job they are named after. They are filed under whichever job finishes first into run-job.mjs's shared `<out>-kept-failures` folder, so the dump named m00 here (seq-session-lifecycle) is m504's own first pass, not a control failure. No job retried anything. The fix is card cbc2bb1e.
