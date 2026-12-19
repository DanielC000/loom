# Card d75b088d: the deliver-all withholding of an agent-stamped bundled name

New test `loom_skills::inject::tests::a_locked_role_deliver_all_withholds_an_agent_stamped_bundled_name_and_delivers_human_stamped_and_pristine_bundled_ones`, mutants `m5726` to `m5729` (`mutants.json`), and the new Rust clause on the collision row in `judge/traceability/b1-fsgit-round17.tsv`. `leg.sh <40-hex commit> <leg>` runs one Linux leg on judgebox through `judge/tools/gated-run.mjs --remote judgebox`.

| Log prefix | Tip | What it shows | Status |
| --- | --- | --- | --- |
| `fmt-1`, `clippy-1`, `test-1`, `xtask-1`, `unit-1`, `mutants-1` | `420f34bc2` (before any merge of rust-port) | the Linux legs of the test and mutants as first written: all EXIT=0, test 2307 passed 0 failed, control 42 tests 0 failed, all four mutants KILLED | superseded by `m-` |
| `m-fmt`, `m-clippy`, `m-test`, `m-xtask`, `m-mutants` | `50fc89b46` (rust-port `0a64f39aa` merged) | the same legs on the merged tip: all EXIT=0, test 2311 passed 0 failed, control 42 tests 0 failed, `m5726` to `m5729` KILLED, the new test among the failures each time | CURRENT |
| `r2-*` (not `r2-eol-guard`) | merge of rust-port `d512b5244` with the round-17 file | the B1 checks (`map-b1 --check`, `build-matrix` write and `--check`, `check-row-notes` and its selftest, `b1-rounds-selftest`, `crate-coverage-selftest`, `check-label-length`), all EXIT=0 | superseded by `r4-` |
| `r2-eol-guard` | the same | FAIL: superseded and self-referential. The guard flagged its own untracked, bare-LF log; no other file was flagged | SUPERSEDED by `r3-eol-guard` |
| `r3-eol-guard` | after the round-17 commit | the passing run (ALL PASS). It was run to a scratch file and written with CRLF so it cannot flag itself. A first version of this file, written by redirecting into the repo, was a FAIL for the same self-referential reason; it was overwritten in place in `25f6c1f13` and is not cited | CURRENT for the EOL guard |
| `r4-*` | `24dcc206b` (rust-port `0a64f39aa` merged) | the same seven B1 checks on the merged tip, all EXIT=0 | CURRENT |

Windows: GitHub run 47681975694, green, with `LOOM_TEST_NO_SKIP=1`, on the trial merge of this branch onto rust-port (tree `42eb0f150`): the new test ran and passed.

Not covered: nothing runs the Rust test cited in the round row from `check-row-notes` (it only checks the test exists and is not gated off). Privacy: the files this branch changes were scanned with NUL bytes stripped for the box user, address and home and the Windows profile name and path: 0 hits.
