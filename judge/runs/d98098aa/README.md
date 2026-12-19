# Card d98098aa: the setup routes (judgebox legs)

Every log is one `leg.sh <sha> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox`; the first `EXIT=` line is the verdict. Red logs are kept.

| Log | Leg | Verdict |
| --- | --- | --- |
| `fmt-1-red`, `test-1-red`, `test-2-red`, `test-4-red`, `test-5`, `xtask-1`, `fmt-5`, `fmt-2` (overwritten, not cited) | first-round and fix-round reds | red, each fixed by the commit after it |
| `fmt-3`, `fmt-4`, `clippy-1`, `clippy-4`, `test-6`, `test-7`, `xtask-2`, `xtask-3` | first round | EXIT=0 |
| `scn-1`, `scn-2` | the 30 filtered scenarios | 26 green; the four reds need P8-3 (task list route) and P8-5 (sessions) |
| `mutants-1` to `mutants-5`, `mutants.json` | 29 mutants | all KILLED (`m5451` after its test was strengthened) |
| `fmt-6`, `clippy-6`, `test-8`, `xtask-4` | fix round 1, code tip `cdd93703b` | EXIT=0 |
| `fmt-7`, `clippy-7`, `test-9`, `xtask-7` | fix round 2, code tip `311dc9621` | EXIT=0 |
| `fmt-8`, `clippy-8`, `test-10` (2229 passed, 0 failed), `xtask-8` | the forward-merge of `rust-port` (03baf4ff, b658b1e6, 65acbc2e), merge commit `3a9fb9a28` | EXIT=0 |
| `fmt-9`, `test-11` (2233 passed, 0 failed), `clippy-10`, `xtask-9` | the forward-merge that adds `38bf67c9e` (fe83bb97), merge commit `9c75ce476` | EXIT=0 |
| `clippy-9` | the same tree: ABORTED, the run was cut by a stop before it ended (no `EXIT=` line); never cited, replaced by `clippy-10` | aborted |
