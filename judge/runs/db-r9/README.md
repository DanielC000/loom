# DB B1 round 9 mutant runs

`windows-*` and `linux-*` (WSL, git 2.34) are the rule-3 runs of the round's 37 mutants (m2450-m2486), one report per chunk, all with `judgeDirty: false`. m2450 and m2452-m2486 ran at the committed tip d1cc9baf; m2451 (`windows-*-m2451`, `linux-*-m2451`) was added in a fix round and ran at the committed tip c0231753, on WSL from a `git archive` of that tip in the same way as below.

The WSL runs came from a `git archive` of that tip extracted into a fresh directory with `core.eol=lf`, installed with `--frozen-lockfile`, built, and committed there as a single init commit, so a Linux report's `judgeSha` names that init commit and not a commit of this repo. The init commit's tree (3d2b2e0d) differs from the committed tip's (8bc28675 at d1cc9baf) only by the six tracked `packages/daemon/test/census/raw/*-console.log` files, which the export lacks because `.gitignore` line 6 (`*.log`) makes its `git add .` drop them; judge/ and packages/*/src have zero content or mode differences (measured by diffing the two trees).

The mutants are in `mutants/db-r9-mutants.mjs`, grouped by the scenario file that kills them: m2450-m2468 and m2482-m2484 by `scenarios/b1-db-r9-homes.mjs`, m2469-m2481, m2485 and m2486 by `scenarios/b1-db-r9-lead.mjs`.
