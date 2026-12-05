# c1ee074b round-2 legs: where the numbers come from

Both legs ran commit 46d7ed40a on judgebox with the same request (m247 + m229 + m10..m13, so a family control is included), at 1 lane and at 3 lanes.

- Each wall time in `timing.txt` runs from the `RAM-GATE ... at <time>` line at the top of the leg log (`leg-lanes1.txt`, `leg-lanes3.txt`) to the time the leg's command returned. That end time was read from the host clock when the command returned and is not in a committed log; the committed lines that bound it are the leg log's `ssh-run: judge exit 0` line and the per-job seconds below.
- Each job's seconds come from the `OK ...  <n>s` line of its own log under `lanes1/` and `lanes3/`; its lane comes from the `JOB <name> lane <k>` lines in the leg log.
- At 3 lanes lane 0 ran the control (966 s), m10 (79 s) and m13 (49 s), which is 1094 s, close to the 1144 s wall including the build; the 1-lane wall (2829 s) is close to the 2774 s sum of its jobs.
- These legs predate the narrowing of the identity control to non-control mutants (round 3). Their control (65 scenarios) re-ran the family control's scenarios, so the control's 966 s is an upper bound and the 3-lane speedup shown is conservative.
