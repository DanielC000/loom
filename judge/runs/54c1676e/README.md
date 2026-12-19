# 54c1676e: logs of the three rounds

Every log ran at the commit named in its file name and in the table. A later round's logs add to the earlier ones; none was replaced.

| Round | Log | Where | Commit | What |
|---|---|---|---|---|
| 1 | `rust-at-001cfe713.txt` | judgebox (linux) | `001cfe713` | `cargo fmt --check`, clippy `-D warnings`, `xtask ci`, `cargo test --workspace` |
| 1 | `red-at-001cfe713.txt` | judgebox | `001cfe713` | the first mutants: all six banned `std::env` functions under clippy, a removed manifest row, a read row marked internal, an unlisted `Env` read, a NaN-only knob, the loopback key before the bind |
| 1 | `slice-at-001cfe713.txt` | judgebox | `001cfe713` | `pnpm install`, `pnpm build`, then `slice-compare.mjs` (`SLICE-EXIT=0`) |
| 2 | `box-at-cbac646a1.txt` | judgebox | `cbac646a1` | `cargo check --locked --workspace` first, then fmt, clippy, `xtask ci`, `cargo test --workspace`, `slice-compare` |
| 2 | `mutants-at-cbac646a1.txt` | judgebox | `cbac646a1` | eight banned env functions, the four reviewer mutants, a NaN-only knob, an infinite `*_MS` unclamped, a non-Unicode value skipped, the parser rejecting `Infinity`, the gitignore after the key, the key before the bind |
| 2 | `windows-at-cbac646a1.txt` | this Windows host, RAM-gated | `cbac646a1` | `cargo test -j 2 -p loom` and the case-insensitivity mutant, red |
| 3 | `box-and-mutants-at-c9323b9b3.txt` | judgebox | `c9323b9b3` | the same gate legs including `cargo check --locked --workspace` and `slice-compare` (`SLICE-EXIT=0`), then an unmutated control and each mutant: the gitignore code of `cbac646a1` (red on a non-UTF-8 file), Debug printing inherited values, the keep-Infinity list ignored, the settle default unclamped, a hex literal rounded twice |
| 3 | `windows-at-c9323b9b3.txt` | this Windows host, RAM-gated (raw KB on the line) | `c9323b9b3` | `cargo test -j 2 -p loom -p loom-contract` |

Not run: the other crates' tests on Windows.
