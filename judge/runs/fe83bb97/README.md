# fe83bb97: an explicit null kanbanColumns is absent

Every leg ran on judgebox (Linux) from a fresh `git archive` of the committed sha, `--locked`, nice 10, through `judge/tools/gated-run.mjs --remote`. `box.sh` runs on the box, `up.sh` drives it. The first `EXIT=` line of each log is the result. Windows is not covered here.

| Files | Source sha | What | Result |
| --- | --- | --- | --- |
| `00-upload` to `04-xtask`, `m5595-mutant`, `m5596-mutant` | `f759fa355` | the fix alone: fmt, clippy `-D warnings`, `cargo test --workspace`, `cargo xtask ci`, two resolver mutants | legs EXIT=0; both mutants EXIT=101 (RED on the named tests) |
| `r2-*`, `m5597-*` | `9a5449563` | superseded: the same legs on the first forward-merge, before `rust-port` advanced to `088021973` | all EXIT=0; kept as evidence only, not the final tip |
| `r3-00-upload` to `r3-04-xtask` | `cecd250ef` | FINAL: the same four legs on the merge containing `088021973` | all EXIT=0; `r3-03-test` has 31 `test result: ok` blocks, no FAILED |
| `r3-m5597-control`, `r3-m5597-mutant` | `cecd250ef` | `seed::notice::tests::an_explicit_null_kanban_columns_files_the_card_in_the_default_landing_column` alone: unmutated, then with the resolver's `Some(Value::Null)` arm dropped (m5597) | control EXIT=0 (1 passed); mutant EXIT=101 (that test FAILED) |
