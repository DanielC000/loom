# ad41d0dc (3c-2): the spawn env after the sessionEnv merge

Legs ran on judgebox through `gated-run --remote judgebox` and `leg.sh`, every cargo step `--locked`. Tree of the source under test is the one of commit `6debe92d4`; later commits change only `leg.sh` and evidence files.

| Log | Leg | Result |
|---|---|---|
| fmt-1.txt | `cargo fmt --check` at `62b5d4690` | EXIT=1, one import wrap (fixed in `6debe92d4`) |
| fmt-2.txt | `cargo fmt --check` at the final tip | EXIT=0 |
| clippy-1.txt | `clippy --workspace --all-targets -D warnings` at `6debe92d4` | EXIT=0 |
| test-1.txt | `cargo test --workspace`, `LOOM_TEST_NO_SKIP=1`, at `6debe92d4` | EXIT=0 |
| mutants-1.txt | m6386-m6400 first pass | 8 killed; 7 BAD-SPEC (multi-line `old` against CRLF text, nothing ran) |
| mutants-2.txt | the 7 BAD-SPEC mutants after `leg.sh` strips `\r` | 7 killed |
| win-1/ | hosted `cargo test -p loom` (run 48046567062, request `request-used-by-lead.json`) on a merge of this tip onto rust-port `35b94cc4a`, collected against tree `146dc167d` | Windows and Linux EXIT=0, 20 passed 0 failed on each, 16 of 16 expectTests ok |

The `spawn_env` module has 20 tests (the Windows and Linux runs both report 20).

Mutants: m6386-m6400, 15 of 15 killed, each by a failing `spawn_env::tests` test. A kill here is an assertion failing in a named test, not a build error (mutate.mjs counts a build error as MISBUILT).

The tests pass `EnvPlatform` as a parameter, so every Windows case-variant test also runs on Linux; none is a `#[cfg(windows)]` fn. What no leg covers: a real node-pty child's env block on Windows (loom_pty's own tests), and the caller that supplies the process env, the token and the paths (a later card). `windows-request.json` is the request the hosted leg was built from (tag renamed in `win-1/request-used-by-lead.json`).
