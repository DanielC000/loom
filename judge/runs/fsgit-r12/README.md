# fs-git B1 round 12 (card 0676103d) run records

All legs ran through `judge/tools/gated-run.mjs` against tip `7494f977aa4358661415950e34df6c127b6604d8` (tree `930c87702658757974f4128fd31cb880e4af43aa`) with a clean working tree; these logs are the only files added after it.

- Windows 11: `fsgit-round12-win-scenarios.txt` (11/11 scenarios, one SKIPPED SIGTERM leg), `fsgit-round12-win-mutants-{a,b,c}.txt` (m4049 in `a`, m4050-m4054 in `b`, m4055-m4060 in `c`; all killed, rule 3 confirmed).
- Linux (WSL2 Ubuntu-22.04, a `git archive` of the tip extracted with `core.autocrlf=false` and `core.eol=lf` into a new tree, built there): `fsgit-round12-linux-scenarios.txt` (11/11, one SKIPPED directory-order precondition), `fsgit-round12-linux-mutants.txt` (m4050-m4060 killed, rule 3 confirmed; m4049 SKIPPED (platform)). `linux-tree-t3-env.txt` holds the tree's text-file CR count (7) and the node and git versions.
- The Linux tree has no `.git`, so its reports carry no judgeSha; the tip above names it.
