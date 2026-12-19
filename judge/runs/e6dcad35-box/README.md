# Card e6dcad35 box run

Verifies the merge-gate interval state repository and the in-transaction `gateOwed` clear on a cadence change.

## What ran, and on what

- Source: a fresh `git archive` of committed sha `279af3b369462f88532daf11389036c81e55816b` (tree `dee9db98b02b09d7cca7dd7ed320de9535930c7d`), unpacked on the judgebox (Linux x86_64) under its judge dir. Every log's first line echoes that commit and tree.
- Each leg ran as `nice -n 10`, `-j 4` for cargo, with `MemAvailable >= 6815744 kB` checked in the same command (the value is in each log's header).
- `fmt.txt`: `cargo fmt --check`. `clippy.txt`: `cargo clippy -j 4 --workspace --all-targets -- -D warnings`. `test.txt`: `cargo test -j 4 --workspace` (29 test binaries, 914 passed, 0 failed). `xtask.txt`: `cargo xtask check`.
- `xtask check` needs a git work tree, which an archive lacks. The leg did `git init`, `git add -A` and one commit over the unpacked archive. That git normalizes CRLF to LF under `.gitattributes`, so the tree it computes (`git tree` line in `xtask.txt`) differs from the archive's tree above. The archive tree is the source identity; the box tree is only the normalized copy xtask read.
- `mutants.txt`: nine one-line source mutants, each applied to the box copy, run with `cargo test -j 4 --no-fail-fast -p loom-contract -p loom-store -p loom-gateway -- merge_gate_state config_routes::tests::a_cadence`, then reverted with `git checkout`. Every mutant is RED, each dying by an assertion (`assertion left == right failed`, or the route test's own `assert!`), never a compile error.

| Mutant | Change | Killed by |
|---|---|---|
| M1 | clear without the owed guard | contract not-owed test; store per-repo test; route test |
| M2 | reset the ungated counter | contract; store byte-exact; route |
| M3 | leave `gate_owed` set | contract; store byte-exact; route |
| M4 | clear only the first owing repo | store per-repo; route |
| M5 | no ring cap | contract ring-cap test |
| M6 | wrong `reason` string | store byte-exact; route |
| M7 | inverted cadence compare (`config_routes.rs`) | both route tests. Guards the EXISTING trigger code, not new code. |
| M8 | `ClearGateOwed` does nothing | route test |
| M9 | the one shared `at` ignored | store byte-exact and shared-`at` tests |

## How the logs were filtered

NUL bytes and CRs stripped; the box home path rewritten to `~`, the box user name to `<box-user>`, any private-range IP and Windows profile path masked (none remained). Every `warning: in the working copy of ... CRLF will be replaced by LF` line was dropped (16284 lines in the xtask leg, from `git add -A` over the CRLF working copy); nothing else was filtered. The mutant log keeps only error, panic, assertion and test-result lines (`grep`, first 30 per mutant); the filter is the one in the run script and cannot hide a passing mutant, since a surviving mutant shows `test result: ok` for every binary.

## What this does NOT cover

- No judge scenario: the Rust daemon serves `PATCH /api/projects/:id/config` but not `/merge-gate/status` or `/merge-gate/gate-next`, and no scenario pins the cadence clear. Parity with TS is shown by the hand-derived byte string in the store test (`merge-gate-interval.ts:173`, `db.ts:12378`), not by a TS run.
- Linux only. The Windows build of these tests was not run (the host's RAM was below the gate for even a `cargo check`).
- The ungated-landing recorder, which creates rows lazily, is not ported; the tests seed rows through the repository's `put`.
- `NoGateOwedClear` remains the fixture default; only `loom`'s `main.rs` wires `ClearGateOwed`, and no test boots `main`.
