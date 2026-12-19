# Card 004abb12, sub-card F0: the boot seeders (bundled profiles, setup and platform homes)

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed. Linux only; the Windows run is the Lead's.

| Log | What it shows |
| --- | --- |
| `fmt-1-red.txt` | RED: rustfmt diffs in the first commit (fixed by `cargo fmt`). |
| `unit-1-red.txt` | RED: one test of mine executed a `SELECT` through `execute` (fixed); the other 75 passed. |
| `fmt-2.txt`, `clippy-1.txt`, `test-1.txt`, `xtask-1.txt`, `gen-1.txt` | Final tip `4f1b1deb9`: all EXIT=0; `test-1.txt` 1846 passed, 0 failed. |
| `mutants-1.txt`, `mutants-2.txt`, `mutants.json` | 43 crate-local mutants, each KILLED by a named test, one control per filter; `s34` survived `mutants-1.txt`, a test was added, `mutants-2.txt` re-runs it KILLED. |
| `fmt-3-red.txt` | Fix round 1, RED: one rustfmt diff (the `seed_boot` call in `boot.rs`), fixed by hand. |
| `fmt-4.txt`, `clippy-2.txt`, `test-2.txt`, `xtask-2.txt`, `gen-2.txt` | Fix round 1 tip: all EXIT=0 (`test-2.txt` is at `f18924f62`, code-identical to the tip). |
| `mutants-3.txt` to `mutants-6.txt` | Fix round 1: the new `n01` to `n06` (home pin path, conflict refusal, profile binding order, platform home transaction, project insert conflict check) all KILLED, `n05` and `n06` in `mutants-4.txt` after their multi-line patterns were made single-line (the box archive has CRLF); every earlier mutant on `homes.rs`, `setup.rs`, `platform.rs` and `seed.rs` (`s07` to `s34`) re-run KILLED. |
| `fmt-5.txt`, `clippy-3.txt`, `test-3.txt`, `xtask-3.txt`, `mutants-7.txt` | Fix round 2 (`Store::close`, the boot test with a git-init home) at `b2fd23d42`: all EXIT=0; `n07` KILLED. |
| `fmt-6.txt`, `clippy-4.txt`, `test-4.txt`, `xtask-4.txt`, `mutants-8.txt` | Fix round 2 on the merged tip `5d8839cab` (rust-port `f57a0be5a` merged): all EXIT=0. `n08` (the boot walks nothing) and `n09` (a failed walk is pinned) KILLED; `n01`, `n02` re-run KILLED. `mutate.mjs` gained an optional `test` field to run an integration test target. |
| `win-fix-90fbc4415-red/` | Windows run 47626879136, tree `adee3852`, tip `90fbc4415`: first EXIT=101, 1988 passed, 1 FAILED. RED: `the_boot_seeds_the_profiles_and_homes_and_a_second_boot_adds_nothing_in_both_dev_states` (the second `prepare` found `daemon.lock` still held). Root cause: dropping the last `Store` handle releases the lock later, on the DB thread, so `drop(first); prepare()` raced it; fixed by `Store::close` and the boot test using it. |
| `win-fix2-934afe726/` | Windows run 47629047474, tree `def327aa`, tip `934afe726`: first EXIT=0, 2046 passed, 0 failed, 0 ignored, including the 4-case boot test and both lock tests. |
| `scenarios-rust-1.txt` | 19 candidate scenarios against the Rust binary: 5 green, 14 read a route that is not landed (see the cutover notes). |
| `scenarios-ts-reference-1.txt` | The same 19 against the TS reference daemon (an `ssh-run` that built the reference): 19 of 19 green. The control for the line above. |
