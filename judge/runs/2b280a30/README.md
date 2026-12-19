# Card 2b280a30: loom-store preset prompts and suggestions

Every log is a `judge/runs/2b280a30/leg.sh <commit> <leg>` run through `judge/tools/gated-run.mjs --remote judgebox` (fresh `git archive`, `--locked`, `nice 10`, `TMPDIR` outside the checkout, box `MemAvailable` at least 6815744 kB), scrubbed by gated-run. The legs below are Linux. **Windows (2026-12-06, run by the Lead on a GitHub runner, run 47587940828, `win/`):** `cargo test` EXIT 0, 568 passed, 0 failed, on source tip `530c0638b` (`loom-store` 460 including all 25 preset tests; `loom-contract` ok). The review round after it changed only `presets/tests.rs` (the three split-closure controls) and docs; that change has Linux runs (`*-round2.txt`) and NO Windows run.

`crates/`, `Cargo.toml` and `Cargo.lock` are byte-identical across every tip below; later commits change only `judge/`, `docs/` and the mutate tool's `--apply` mode.

| Log | Tip | Result |
| --- | --- | --- |
| `fmt-red-before-format.txt` | `41532a7c8` | RED: five rustfmt diffs (kept as history); fixed in the next commit |
| `fmt.txt` | `813eb368c` | `cargo fmt --all -- --check` EXIT 0 |
| `clippy.txt` | `813eb368c` | `cargo clippy --workspace --all-targets --locked -D warnings` EXIT 0 |
| `cargo-test-presets.txt` | `813eb368c` | the 25 preset tests pass (`loom-store` lib) |
| `cargo-test-workspace.txt` | `813eb368c` | `cargo test --workspace --locked --no-fail-fast`: 1192 passed, 0 failed (`loom-store`: 460) |
| `xtask-ci.txt` | `2ecaa5e68` | `cargo --locked xtask ci` EXIT 0 (the box tree gets a `git init` and `git add -A` first: xtask lists files through git) |
| `mutants-all.txt` | `07c22d203` | 20 crate-local mutants (`judge/tools/store-presets-mutate.mjs all`): 20 RED, 0 alive, each RED on named tests |
| `differential-green.txt` | `87e7e841f` | `judge/tools/store-presets-compare.mjs`: PASS, 41 operations, 0 differences (TS `Db` vs Rust `Store`) |
| `differential-red-dedupe-without-trim.txt` | `813eb368c` | known-bad Rust tree (`dedupe-without-trim`): FAIL, 74 differences |
| `differential-red-position-is-the-count.txt` | `813eb368c` | known-bad Rust tree (`preset-position-is-the-count-not-max-plus-one`): FAIL, 10 differences |
| `slice-compare-red-the-same-as-the-parent.txt` | `2ecaa5e68` | the existing slice-compare: RED on ONE row, `GET /api/sessions` (the TS reference lists `modalHold` and `drainBlock` per session, the Rust list does not) |
| `slice-compare-at-the-parent-red.txt` | the parent `5add93bd5` plus `slice.sh` only (a throwaway commit object, no branch) | the SAME single row RED: the slice failure is not from this card |

The race tests' split-closure controls are in `crates/loom-store/src/presets/tests.rs` (`the_split_*`): each asserts the defect a split check-then-write produces (a duplicate suggestion per racer, a preset per racer, every dismisser told "done", a repeated position).
