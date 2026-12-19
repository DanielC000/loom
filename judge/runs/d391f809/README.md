# Card d391f809: keep the Rust canonical git reads off the optional index lock (TS `1143e6c3`)

What ships and why: `docs/decisions/d391f809-canonical-git-reads-never-take-the-optional-index-lock.md` and the `Canonical git: the optional index lock` section of `docs/cutover-notes.md`.

Box legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on the test and mutant legs). Platforms: Linux (judgebox) for the box legs; Windows and Linux for `request-cargo.json`, run on the Lead's trial tree `225ad03859afc96ac956c462ca925499c6ec177c` (rust-port `642db8998` plus this branch), collected in `remote-cargo-t1/`: run `48546610241`, Linux EXIT 0 (22 passed) and Windows EXIT 0 (23 passed, git 2.56.1.windows.1), 4/4 expectTests on both.

| Log | Tip | What it shows |
| --- | --- | --- |
| `test-1.txt` | `3f78c9c0b` | `cargo test --workspace`, `EXIT=0`, the four `canonical_git::index_lock_tests` ok. |
| `fmt-1.txt` | `3f78c9c0b` | `cargo fmt --check` RED (`EXIT=1`): rustfmt wanted a wrapped `assert_ne!` and the module order; fixed by hand from this log. |
| `clippy-1.txt`, `xtask-1.txt` | `3f78c9c0b` | clippy `--workspace --all-targets -D warnings` and `cargo xtask ci`, both `EXIT=0`. |
| `mutants-1.txt` | `3f78c9c0b` | `mutants.json` m6824-m6829 (spec in this folder), control green (`ran=22 failed=0`), all six KILLED, each by the assertion predicted below. |
| `fmt-2.txt`, `clippy-2.txt`, `test-2.txt`, `xtask-2.txt` | `5a55f3083` | the same four legs on the tip after the fmt fix, all `EXIT=0`; `test-2.txt` runs the four new tests ok. The mutants were run on `3f78c9c0b`; `5a55f3083` changes only formatting and the module order in the two files, so they were not re-run. |

Predictions, made before the run: m6824 (pin never pushed) killed by the env unit test and the status test; m6825 (ambient not stripped) by the env unit test only, since a later duplicate wins in the child's environment; m6826 (pin `1`) by both; m6827 (pair dropped) and m6828 (pair says `true`) by the four-shape diff test; m6829 (Windows spelling ignored) by the env unit test only. The logs match.

## Not covered

- Windows: the new tests are green on the hosted Windows runner (see above), but mutants were judged on Linux only, and no run kills a real git mid-lock on Windows.
- m6829 is killed only by a pure-function check with `windows=true`; no test runs a Windows process with a mixed-case ambient key.
- The TS kill-in-the-lock-window checks (K1/K2) are not ported (race-based); the index-hash checks are the deterministic equivalent.
- `loom-setup-host`'s runner is untouched (no `status`/`diff`); card `052e6315` must carry both pins when it merges the runners.
