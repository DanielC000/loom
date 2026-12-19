# dcd9db61: the failed-boot home release

No production code changed. The race behind `boot_order.rs` `a_boot_that_fails_after_the_claim_frees_the_home` is test-only: a child forked by a sibling test thread holds the lock's open file description until its exec. See `docs/cutover-notes.md`, "The home lock and the fork window".

## Linux legs on judgebox (`leg.sh`, through `judge/tools/gated-run.mjs --remote judgebox`)

| Log | Commit | What | Result |
| --- | --- | --- | --- |
| `fmt.txt`, `clippy.txt`, `new.txt`, `mutants-fork.txt` | the commit that moved the fork test to its own binary (just before `c38683739`) | fmt, clippy (workspace, all targets, locked, `-D warnings`), the targeted tests, m6180 | `EXIT=0` each |
| `mutants.txt` | the commit with single-line specs, before the move | control green, m6176, m6177, m6179 and m6180 (in its first home) KILLED | `EXIT=0`; `mutants-r1.txt` is the first run, where m6176 and m6179 were BAD-SPEC (multi-line specs matched zero times) |
| `test.txt`, `xtask.txt` | `c6dffe745` (before the test moved to its own loom-store binary) | workspace test, `cargo --locked xtask ci` | `EXIT=0`; kept, superseded by the two below |
| `test-merged.txt`, `xtask-merged.txt` | the merged tip (this branch's HEAD after `git merge rust-port`) | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --locked`, `cargo --locked xtask ci` | `EXIT=0` each |

m6180 is a seeded bug in the new test (the child gets `Stdio::null()`), a red proof of that test and not a production mutant.

## Windows and Linux hosted legs (`windows/`)

Run 47948861453, collected byte-identically with `collect.mjs --tree 446c0b8a2f6297b9303ef21daff8a3f7661ab9b1`. Windows 878 passed, 0 failed; Linux 883 passed, 0 failed. Each of the five `request-cargo.json` expectTests shows `... ok` once per OS (counted in the two logs: 2 matches each).

The tested tree is the COMBINED merge: the `964ca6a4` tip, the `75b05567` tip and this card's `c38683739`, with a docs-only `cutover-notes.md` conflict left in. This branch's merge of `rust-port` resolved that conflict by keeping both sides' sections, and `git diff 446c0b8a2f6297b9303ef21daff8a3f7661ab9b1 HEAD -- crates Cargo.lock` is empty, so the crates the hosted run tested are the crates of this tip. The `repo=<owner>/loom` provenance line is the public slug and is not scrubbed.

## What these do not cover

The fork window itself was never observed: no seam inside `prepare` exists to fork in. The Windows leg shows no refusal there; it does not show why. Four loom-store lib tests that assert an immediate re-claim are a known same-class risk left for a follow-up card.
