Linux evidence for the r2 round of card acff097e family E, run on the shared box through judge/ci/ssh-run.mjs under judge/tools/gated-run.mjs, from a fresh git archive of commit 8a609e0a39e8f6b2775ea5720e64fa7c741b3ab1 (tree f9d14a7f32c358278005574b17fda4263d8ff769).
scenarios.txt: merge-quarantine-batch-raise and merge-quarantine-batch-candidate-commit-raise, 2/2 green, 38 checks.
m4301..m4304.txt: each mutant killed (rule-3 confirmed) by the quarantine scenario that asserts the changed check; m00.txt: control green.
Files are copied byte-for-byte from the collected output under short names; ssh-run's run folder is removed by the tool after collection.
