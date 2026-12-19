# Card 82301263: the loom-setup project and template tools

Every leg below ran on judgebox through `leg.sh` and `judge/tools/gated-run.mjs --remote judgebox`, from a fresh `git archive` of the named commit, all cargo steps `--locked`. Round 1 ended at `da47f2771` (code) and round 2 (store-fault shapes, review fixes) at `3df641fa1`; the final round's legs are the last block below, and only this folder, logs and notes change after `3df641fa1`. This card's mutant ids are `m5642` to `m5681` and `m5690` to `m5719` (`m5682` to `m5689` belong to `eb30b066`, `m5720` to `02a608a9`).

| Leg | Commit | Log | Result |
| --- | --- | --- | --- |
| fmt | `e5f79dba6` | `fmt-1.txt` | EXIT=1, 14 rustfmt hunks in 6 files (disclosed break; fixed by hand in the next commit) |
| fmt | `da47f2771` | `fmt-2.txt` | EXIT=0 |
| clippy | `da47f2771` | `clippy-6.txt` | EXIT=0 (`--workspace --all-targets -D warnings`) |
| test | `da47f2771` | `test-3.txt` | EXIT=0, `cargo test --workspace --locked --no-fail-fast`, 33 result lines, none failed |
| xtask | `da47f2771` | `xtask-2.txt` | EXIT=0 (`cargo xtask ci`) |
| mutants m5642 to m5672 | `da47f2771` | `mutants-5.txt` | 31 KILLED |
| mutants m5673 to m5681, m5690 to m5711 | `da47f2771` | `mutants-6.txt` | 31 KILLED |

Round 2, all on `3df641fa1` (the first 3 failing test names per mutant are shown in the table, the runner prints no more):

| Leg | Log | Result |
| --- | --- | --- |
| fmt | `fmt-7.txt` | EXIT=0 |
| clippy | `clippy-7.txt` | EXIT=0 |
| test | `test-7.txt` | EXIT=0 (`--workspace --locked --no-fail-fast`) |
| xtask | `xtask-7.txt` | EXIT=0 |
| mutants m5642 to m5672 | `mutants-7.txt` | 31 KILLED |
| mutants m5673 to m5681, m5690 to m5703 | `mutants-8.txt` | 23 KILLED |
| mutants m5704 to m5719 (m5712 to m5719 are new) | `mutants-9.txt` | 16 KILLED |
| focused `m5671`, `m5672` (`mutants-focused.json`, filtered to the one direct test `the_vault_checks_run_in_the_references_order_and_a_refusal_writes_nothing`) | `mutants-10.txt` | both KILLED (`ran=1 failed=1`) |

`mutants-table.md` lists all 70 mutants of `mutants.json` with the tests that failed for each (round 2). The round-1 logs `mutants-5.txt` and `mutants-6.txt` hold the earlier 62.

Earlier logs (`clippy-1` to `clippy-5`, `test-1`, `test-2`, `mutants-1` to `mutants-4`) belong to earlier commits of the same card and are kept as they were. `mutants-1.txt` and `mutants-1b.txt` carry BAD-SPEC lines (the archived files are CRLF on the Windows host, so a multi-line `old` string needed `\r\n`); `mutants-4.txt` has `m5700` SURVIVED, which a test edit then fixed. Their mutant ids are the ones of that time: the final ids are in `mutants.json` and `mutants-table.md`.

Not covered: no Windows leg ran for this card (the Lead's `LOOM_TEST_NO_SKIP=1` run); the tilde test now runs on both platforms (fixture home `abs("/home/u")`). In round 2 a few test appends (`project_update.rs`, `templates.rs`) were made with a shell heredoc instead of Edit; their line endings were repaired with `--fix`. One test append in `crates/loom-contract/src/workflow_template/tests.rs` was made with a shell `printf`; its line endings were repaired with `working-tree-eol-guard.mjs --fix`.
