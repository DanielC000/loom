Windows evidence for card acff097e family E, GitHub Actions run 47390973076 (Windows only: 16 mutants plus the m00 control, all killed and rule-3 confirmed, control green).
snapshot=6442b2dbf1572ea0992b7d5bb5107cb5f3c5d43c (of the r1 source tip)
sourceTip=3037806e75001663e4fb544e1506f7c56fba52a9
sourceTree=f6f877787e79bcd0bb1363d17d20fe9134484c24
Collected with: gh run download 47390973076; node judge/ci/collect.mjs <dl> <col> --snapshot 6442b2dbf1572ea0992b7d5bb5107cb5f3c5d43c
Layout: collect.mjs's own paths are too long once under judge/runs/acff097e-e/ (up to 231 chars), so each file is copied byte-for-byte to a short name keyed by mutant number. Content, including the job= lines, is unedited.
Each line: <short path under this folder's parent judge/runs/acff097e-e/> <- <path collect.mjs wrote, relative to its output dir>. SUMMARY.txt is copied from the collected output's root.
Checks run when copying: every copied file's sha256 equals its collected file's (no mismatch printed over all 69 files), and the longest repo-relative path is 49 characters (limit 200).
gh-win/m00/mutant-log.txt <- judge-windows-m00-control-identity/windows-m00-control-identity-logs/mutant-m00-control-identity.txt
gh-win/m00/provenance.txt <- judge-windows-m00-control-identity/windows-m00-control-identity-provenance.txt
gh-win/m00/report.json <- judge-windows-m00-control-identity/windows-m00-control-identity-report.json
gh-win/m00/mutant.txt <- judge-windows-m00-control-identity/windows-m00-control-identity.txt
gh-win/m1227/mutant-log.txt <- judge-windows-m1227-forged-base-reaches-git-as-a-flag/windows-m1227-forged-base-reaches-git-as-a-flag-logs/mutant-m1227-forged-base-reaches-git-as-a-flag.txt
gh-win/m1227/provenance.txt <- judge-windows-m1227-forged-base-reaches-git-as-a-flag/windows-m1227-forged-base-reaches-git-as-a-flag-provenance.txt
gh-win/m1227/report.json <- judge-windows-m1227-forged-base-reaches-git-as-a-flag/windows-m1227-forged-base-reaches-git-as-a-flag-report.json
gh-win/m1227/mutant.txt <- judge-windows-m1227-forged-base-reaches-git-as-a-flag/windows-m1227-forged-base-reaches-git-as-a-flag.txt
gh-win/m1228/mutant-log.txt <- judge-windows-m1228-forged-base-unvalidated-but-fenced/windows-m1228-forged-base-unvalidated-but-fenced-logs/mutant-m1228-forged-base-unvalidated-but-fenced.txt
gh-win/m1228/provenance.txt <- judge-windows-m1228-forged-base-unvalidated-but-fenced/windows-m1228-forged-base-unvalidated-but-fenced-provenance.txt
gh-win/m1228/report.json <- judge-windows-m1228-forged-base-unvalidated-but-fenced/windows-m1228-forged-base-unvalidated-but-fenced-report.json
gh-win/m1228/mutant.txt <- judge-windows-m1228-forged-base-unvalidated-but-fenced/windows-m1228-forged-base-unvalidated-but-fenced.txt
gh-win/m234/mutant-log.txt <- judge-windows-m234-batch-may-have-landed-wording/windows-m234-batch-may-have-landed-wording-logs/mutant-m234-batch-may-have-landed-wording.txt
gh-win/m234/provenance.txt <- judge-windows-m234-batch-may-have-landed-wording/windows-m234-batch-may-have-landed-wording-provenance.txt
gh-win/m234/report.json <- judge-windows-m234-batch-may-have-landed-wording/windows-m234-batch-may-have-landed-wording-report.json
gh-win/m234/mutant.txt <- judge-windows-m234-batch-may-have-landed-wording/windows-m234-batch-may-have-landed-wording.txt
gh-win/m244/mutant-log.txt <- judge-windows-m244-batch-quarantined-outcome-is-cached/windows-m244-batch-quarantined-outcome-is-cached-logs/mutant-m244-batch-quarantined-outcome-is-cached.txt
gh-win/m244/provenance.txt <- judge-windows-m244-batch-quarantined-outcome-is-cached/windows-m244-batch-quarantined-outcome-is-cached-provenance.txt
gh-win/m244/report.json <- judge-windows-m244-batch-quarantined-outcome-is-cached/windows-m244-batch-quarantined-outcome-is-cached-report.json
gh-win/m244/mutant.txt <- judge-windows-m244-batch-quarantined-outcome-is-cached/windows-m244-batch-quarantined-outcome-is-cached.txt
gh-win/m267/mutant-log.txt <- judge-windows-m267-batch-commit-kill-raises-no-latch/windows-m267-batch-commit-kill-raises-no-latch-logs/mutant-m267-batch-commit-kill-raises-no-latch.txt
gh-win/m267/provenance.txt <- judge-windows-m267-batch-commit-kill-raises-no-latch/windows-m267-batch-commit-kill-raises-no-latch-provenance.txt
gh-win/m267/report.json <- judge-windows-m267-batch-commit-kill-raises-no-latch/windows-m267-batch-commit-kill-raises-no-latch-report.json
gh-win/m267/mutant.txt <- judge-windows-m267-batch-commit-kill-raises-no-latch/windows-m267-batch-commit-kill-raises-no-latch.txt
gh-win/m3521/mutant-log.txt <- judge-windows-m3521-batch-quarantine-fallback-reason-is-generic/windows-m3521-batch-quarantine-fallback-reason-is-generic-logs/mutant-m3521-batch-quarantine-fallback-reason-is-generic.txt
gh-win/m3521/provenance.txt <- judge-windows-m3521-batch-quarantine-fallback-reason-is-generic/windows-m3521-batch-quarantine-fallback-reason-is-generic-provenance.txt
gh-win/m3521/report.json <- judge-windows-m3521-batch-quarantine-fallback-reason-is-generic/windows-m3521-batch-quarantine-fallback-reason-is-generic-report.json
gh-win/m3521/mutant.txt <- judge-windows-m3521-batch-quarantine-fallback-reason-is-generic/windows-m3521-batch-quarantine-fallback-reason-is-generic.txt
gh-win/m3522/mutant-log.txt <- judge-windows-m3522-batch-not-started-candidate-reported-started/windows-m3522-batch-not-started-candidate-reported-started-logs/mutant-m3522-batch-not-started-candidate-reported-started.txt
gh-win/m3522/provenance.txt <- judge-windows-m3522-batch-not-started-candidate-reported-started/windows-m3522-batch-not-started-candidate-reported-started-provenance.txt
gh-win/m3522/report.json <- judge-windows-m3522-batch-not-started-candidate-reported-started/windows-m3522-batch-not-started-candidate-reported-started-report.json
gh-win/m3522/mutant.txt <- judge-windows-m3522-batch-not-started-candidate-reported-started/windows-m3522-batch-not-started-candidate-reported-started.txt
gh-win/m3531/mutant-log.txt <- judge-windows-m3531-batch-settle-note-lists-candidates-reversed/windows-m3531-batch-settle-note-lists-candidates-reversed-logs/mutant-m3531-batch-settle-note-lists-candidates-reversed.txt
gh-win/m3531/provenance.txt <- judge-windows-m3531-batch-settle-note-lists-candidates-reversed/windows-m3531-batch-settle-note-lists-candidates-reversed-provenance.txt
gh-win/m3531/report.json <- judge-windows-m3531-batch-settle-note-lists-candidates-reversed/windows-m3531-batch-settle-note-lists-candidates-reversed-report.json
gh-win/m3531/mutant.txt <- judge-windows-m3531-batch-settle-note-lists-candidates-reversed/windows-m3531-batch-settle-note-lists-candidates-reversed.txt
gh-win/m3534/mutant-log.txt <- judge-windows-m3534-batch-settle-note-swaps-the-candidates-reasons/windows-m3534-batch-settle-note-swaps-the-candidates-reasons-logs/mutant-m3534-batch-settle-note-swaps-the-candidates-reasons.txt
gh-win/m3534/provenance.txt <- judge-windows-m3534-batch-settle-note-swaps-the-candidates-reasons/windows-m3534-batch-settle-note-swaps-the-candidates-reasons-provenance.txt
gh-win/m3534/report.json <- judge-windows-m3534-batch-settle-note-swaps-the-candidates-reasons/windows-m3534-batch-settle-note-swaps-the-candidates-reasons-report.json
gh-win/m3534/mutant.txt <- judge-windows-m3534-batch-settle-note-swaps-the-candidates-reasons/windows-m3534-batch-settle-note-swaps-the-candidates-reasons.txt
gh-win/m4300/mutant-log.txt <- judge-windows-m4300-solo-squash-step-drops-the-fallback-identity/windows-m4300-solo-squash-step-drops-the-fallback-identity-logs/mutant-m4300-solo-squash-step-drops-the-fallback-identity.txt
gh-win/m4300/provenance.txt <- judge-windows-m4300-solo-squash-step-drops-the-fallback-identity/windows-m4300-solo-squash-step-drops-the-fallback-identity-provenance.txt
gh-win/m4300/report.json <- judge-windows-m4300-solo-squash-step-drops-the-fallback-identity/windows-m4300-solo-squash-step-drops-the-fallback-identity-report.json
gh-win/m4300/mutant.txt <- judge-windows-m4300-solo-squash-step-drops-the-fallback-identity/windows-m4300-solo-squash-step-drops-the-fallback-identity.txt
gh-win/m4301/mutant-log.txt <- judge-windows-m4301-batch-fast-forward-latch-carries-no-op-id/windows-m4301-batch-fast-forward-latch-carries-no-op-id-logs/mutant-m4301-batch-fast-forward-latch-carries-no-op-id.txt
gh-win/m4301/provenance.txt <- judge-windows-m4301-batch-fast-forward-latch-carries-no-op-id/windows-m4301-batch-fast-forward-latch-carries-no-op-id-provenance.txt
gh-win/m4301/report.json <- judge-windows-m4301-batch-fast-forward-latch-carries-no-op-id/windows-m4301-batch-fast-forward-latch-carries-no-op-id-report.json
gh-win/m4301/mutant.txt <- judge-windows-m4301-batch-fast-forward-latch-carries-no-op-id/windows-m4301-batch-fast-forward-latch-carries-no-op-id.txt
gh-win/m4302/mutant-log.txt <- judge-windows-m4302-batch-commit-latch-carries-no-op-id/windows-m4302-batch-commit-latch-carries-no-op-id-logs/mutant-m4302-batch-commit-latch-carries-no-op-id.txt
gh-win/m4302/provenance.txt <- judge-windows-m4302-batch-commit-latch-carries-no-op-id/windows-m4302-batch-commit-latch-carries-no-op-id-provenance.txt
gh-win/m4302/report.json <- judge-windows-m4302-batch-commit-latch-carries-no-op-id/windows-m4302-batch-commit-latch-carries-no-op-id-report.json
gh-win/m4302/mutant.txt <- judge-windows-m4302-batch-commit-latch-carries-no-op-id/windows-m4302-batch-commit-latch-carries-no-op-id.txt
gh-win/m4303/mutant-log.txt <- judge-windows-m4303-quarantine-raiser-verdict-is-never-replayed/windows-m4303-quarantine-raiser-verdict-is-never-replayed-logs/mutant-m4303-quarantine-raiser-verdict-is-never-replayed.txt
gh-win/m4303/provenance.txt <- judge-windows-m4303-quarantine-raiser-verdict-is-never-replayed/windows-m4303-quarantine-raiser-verdict-is-never-replayed-provenance.txt
gh-win/m4303/report.json <- judge-windows-m4303-quarantine-raiser-verdict-is-never-replayed/windows-m4303-quarantine-raiser-verdict-is-never-replayed-report.json
gh-win/m4303/mutant.txt <- judge-windows-m4303-quarantine-raiser-verdict-is-never-replayed/windows-m4303-quarantine-raiser-verdict-is-never-replayed.txt
gh-win/m4304/mutant-log.txt <- judge-windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch/windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch-logs/mutant-m4304-quarantine-raiser-verdict-is-served-to-any-batch.txt
gh-win/m4304/provenance.txt <- judge-windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch/windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch-provenance.txt
gh-win/m4304/report.json <- judge-windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch/windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch-report.json
gh-win/m4304/mutant.txt <- judge-windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch/windows-m4304-quarantine-raiser-verdict-is-served-to-any-batch.txt
gh-win/m4305/mutant-log.txt <- judge-windows-m4305-gone-branch-ledger-gate-is-skipped/windows-m4305-gone-branch-ledger-gate-is-skipped-logs/mutant-m4305-gone-branch-ledger-gate-is-skipped.txt
gh-win/m4305/provenance.txt <- judge-windows-m4305-gone-branch-ledger-gate-is-skipped/windows-m4305-gone-branch-ledger-gate-is-skipped-provenance.txt
gh-win/m4305/report.json <- judge-windows-m4305-gone-branch-ledger-gate-is-skipped/windows-m4305-gone-branch-ledger-gate-is-skipped-report.json
gh-win/m4305/mutant.txt <- judge-windows-m4305-gone-branch-ledger-gate-is-skipped/windows-m4305-gone-branch-ledger-gate-is-skipped.txt
gh-win/m4306/mutant-log.txt <- judge-windows-m4306-adopt-refusal-drops-the-parked-wording/windows-m4306-adopt-refusal-drops-the-parked-wording-logs/mutant-m4306-adopt-refusal-drops-the-parked-wording.txt
gh-win/m4306/provenance.txt <- judge-windows-m4306-adopt-refusal-drops-the-parked-wording/windows-m4306-adopt-refusal-drops-the-parked-wording-provenance.txt
gh-win/m4306/report.json <- judge-windows-m4306-adopt-refusal-drops-the-parked-wording/windows-m4306-adopt-refusal-drops-the-parked-wording-report.json
gh-win/m4306/mutant.txt <- judge-windows-m4306-adopt-refusal-drops-the-parked-wording/windows-m4306-adopt-refusal-drops-the-parked-wording.txt
