# Box mutant run of the re-pinned finds (card 0b924c43)

judgebox, source tip df55c89df497f1e477d7879555bd8866cd5cde75 (tree fc2f59ce5988d6215b47a5032357e0540ff07323), `ssh-run --mutants` of the 34 ids. The run planned 32 jobs (the control and 31 Linux-runnable mutants).

- Only `*-report.json` carries a verdict. The m00 control is green (`linux-m00-control-identity.txt`, `EXIT=0`).
- The `*-failure-*.txt` dumps are NOT attributed to the job they are named after. They are filed under whichever job finishes first into run-job.mjs's shared `<out>-kept-failures` folder, so a dump under `m00` or any other mutant can belong to a job running in parallel. No job retried anything. Here the db-a-ending dump under m00 is m2095's and the role-less dump under m00 is m1979's. The fix is card cbc2bb1e.
- m504 survived in this run (its first pin hit the merge-time live-holder check); its kill is in `../0b9m/`.
