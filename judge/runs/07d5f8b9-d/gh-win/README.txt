Windows evidence for card 07d5f8b9 (family D): GitHub Actions run 47397604091, Windows (windows-2025), 6 mutants plus the m00 control.
Snapshot b085be056c85b0650b371b8ecd85163dd83801fe of tip 577f5c6cc004175c97f441e1ec21f19a1cce2ff6 (every job's sourceTip is that tip).
Source: `gh run download 47397604091` then `node judge/ci/collect.mjs <download> <collected> --snapshot b085be056c85b0650b371b8ecd85163dd83801fe`, both run in a scratch dir.
Result (see SUMMARY.txt, complete=yes, jobsPlanned=7): the m00 control is green; m2191, m2192, m2193, m2194, m4701 and m4702 are each "killed (rule-3 confirmed)".
Which check killed which mutant is in each m<number>/result.txt; the kills match the Linux ones (judge/runs/07d5f8b9-d/mutants-sweep and mutants-claim), except m2192, which on Windows is killed by "the worktree is gone" and on Linux by the missing sibling_sweep event.

Why short paths: collect.mjs writes paths over 200 characters (card 63e6ba5e), so every file is copied byte for byte to the short path below.
Verified: the sha256 of all 21 copied files and of SUMMARY.txt equals the sha256 of the collected original, and every path under gh-win is at most 200 characters.
The collected -report.json files are not copied (evidence files are .txt only).

Mapping, for each <id> in m00-control-identity, m2191-a-recycle-never-sweeps-the-sibling-sessions, m2192-a-landing-never-sweeps-the-sibling-sessions,
m2193-the-sweep-keeps-the-siblings-and-retires-the-kept-session, m2194-the-sweep-marks-the-sibling-exited-without-stopping-its-engine,
m4701-resume-ignores-the-task-claim-of-another-live-worker, m4702-resume-ignores-the-task-claim-of-another-live-worker-sequence
(the short directory is the leading m<number>, m00 for the control):
  m<number>/result.txt      <- judge-windows-<id>/windows-<id>.txt
  m<number>/provenance.txt  <- judge-windows-<id>/windows-<id>-provenance.txt
  m<number>/mutant-log.txt  <- judge-windows-<id>/windows-<id>-logs/mutant-<id>.txt
  SUMMARY.txt               <- SUMMARY.txt
