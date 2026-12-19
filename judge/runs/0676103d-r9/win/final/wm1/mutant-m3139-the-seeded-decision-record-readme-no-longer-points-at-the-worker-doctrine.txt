reference TS contract: primary main 7166e73fc7cf0c57fbfc7e5c953fde47dcd8d334 (fix(git): carry git's own error tail on a non-conflict squash refusal), fork point 934382b4
FAIL  setup-project-init-seeds-the-decision-record-store-of-a-git-and-a-vault-project-with-one-generic-readme  creating a git project and a vault project through the setup route each leaves docs/decisions/README.md as a real file with generic text that points at the worker doctrine, the same bytes for both kinds, and only the git project is a repository  (7 checks, 2120ms)
        x (git) the README is non-trivial, names no Loom product and points at the worker doctrine -- expected [true,false,true] got [true,false,false]
        x (vault) the README names no Loom product and points at the worker doctrine -- expected [false,true] got [false,false]

pid-reuse verdicts (this process only; a shard prints its own): 0 distinct pids judged, 0 reused

0/1 scenarios green (stopped at first red: --bail), 7 checks, 0 skipped, 0 engines outlived a stop, 0 engines stuck, 0 start retries

--- stderr ---
(node:42112) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
[diag] setup-project-init-seeds-the-decision-record-store-of-a-git-and-a-vault-project-with-one-generic-readme: kept <home>\AppData\Local\Temp\judge-failures\setup-project-init-seeds-the-decision-record-store-of-a-git-and-a-vault-project--1795900724550.log

EXIT=1
