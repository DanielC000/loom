# Card 052e6315: one bounded git runner (judgebox legs)

Every log is one `leg.sh <sha> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox`; the first `EXIT=` line is the verdict. Red logs are kept.

## First round (superseded by the fix round below)

Code tip `3659683b49b005f00f496ec9249590b2ee9b1e34`, before the fail-closed cap and before the read-only layer was dropped.

| Log | Leg | Verdict |
| --- | --- | --- |
| `fmt-1-red` | `cargo fmt --check` at the first commit (`1e09fb423`) | EXIT=1, formatting only |
| `fmt-2`, `clippy-2`, `test-2` (3918 passed), `xtask-2` | at that tip | EXIT=0 |
| `mutants-1` | m6843-m6850 (m6849 and m6850's read-only sibling later dropped with the layer) | all KILLED |
| `remote-cargo-t1/` | Windows and Linux hosted cargo run `48558313960`, 10/10 expected tests, both EXIT=0, on the PRE-FIX tree `c3fc08d016b82069ff6c500cd76887091e8b90d1` | green |

## Fix round

Tested tip `0a3ce071050cb8f4fe419e90816270234348164f` (the fix commits plus the forward-merge of `rust-port`).

| Log | Leg | Verdict |
| --- | --- | --- |
| `fmt-3`, `clippy-3`, `test-3`, `xtask-3`, `mutants-2` | the merge tip, before the canonical layer mapped the two new `RunError` variants and before two format fixes | red (fmt, a non-exhaustive match, and everything built on it); never cited as green |
| `fmt-4`, `clippy-4`, `test-4` (`LOOM_TEST_NO_SKIP=1`, 3963 passed, 0 failed), `xtask-4` | fix round tip | EXIT=0 |
| `mutants-3`, `mutants.json` | m6843-m6848, m6850 (kept) and m6878-m6881 (new), each group with an unmutated control | all 11 KILLED |

`remote-cargo-t2/`: Windows and Linux hosted cargo run `48566572349` of `windows-cargo-request.json` on the post-fix tree `a20b20143b88be29abbb6614db72723ea3838295` (source tip `39a6f82d9`): both EXIT=0, 45 passed, 0 failed, 12/12 expected tests.

The box legs are Linux only; the Windows evidence for the fix round is `remote-cargo-t2/`. `remote-cargo-t1/` stays as the run on the pre-fix tree.
