# Card 9b812231: the lock the home claim holds must be a plain file at the checked home path

Record: `docs/decisions/9b812231-home-claim-lock-identity-is-bound-to-the-checked-path.md`. Box legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>` (fresh `git archive`, `--locked`, nice 10, `LOOM_TEST_NO_SKIP=1` on test legs, `df -h` printed first). Mutants are patch files under `mutants/`, committed, applied to the archive by `leg.sh mutant-<name>`. Platform run for the box logs: Linux (judgebox) only.

## Round 1 (identity compare), code tip `82b7a95f7`

| Log | What it shows |
| --- | --- |
| `box-fmt-1-red.txt`, `box-fmt.txt`, `box-clippy.txt`, `box-xtask.txt` | fmt RED once (three wrapped lines), then fmt, clippy `-D warnings` and `cargo xtask ci` EXIT 0. |
| `box-test-1.txt`, `box-test-2.txt` | `cargo test --workspace` twice: EXIT 0, 5187 passed, 0 failed each. |
| `box-control.txt`, `box-mutant-old.txt`, `box-mutant-m1.txt`, `box-mutant-m2.txt`, `box-mutant-m3.txt` | Control 7 passed; the check removed, always-match, cleared-early and path-against-path mutants each died at their own assertion (m3 only on the decoy variant). |
| `box-mutant-m2-VOID-disk-full.txt`, `box-mutant-m3-VOID-disk-full.txt` | VOID: the box disk was full ("No space left on device"). Not cited. |
| `win-r1/` | Not mine: the Lead's Windows run of round 1 (run 49839166021, 7/7 on windows and linux; M1 run 49839165544 and M3 run 49839167119 killed the swap tests, M3 only the decoy one). The M1 and M3 Windows mutants there were built by the Lead from the one-line edits of these box legs. |

## Round 2 (fix round: leaf symlink, hard link, accessor, message), code tip `08111332d`

Code is unchanged from `08111332d` to the tip the final legs ran on (`796c47f3f`, docs only). Source changed in this round: `HomeLock::acquire` opens with no-follow and refuses a link (`StoreError::HomeLockLinked`); `lock_is_at_home` also refuses a link at `daemon.lock` and a held file with other hard links, and names the cause (`LockProblem`); `HomeLock::lock_file` is replaced by `held_stat(fn)`; `NO_AGENT_MARKER` replaces `marker: ""`; two stale "handle and path `dev` differ on NTFS" comments are corrected.

| Log | What it shows |
| --- | --- |
| `box-fmt-r2-red.txt`, `box-fmt-r2.txt` | fmt RED once on `2202de5f9` (two wrapped lines), fixed in `30d75b8a7`, then EXIT 0. |
| `box-control-r2.txt` | `boot::tests::` unmutated: 10 passed (`LOOM_TEST_NO_SKIP=1`). |
| `box-mutant-m0-old-r2.txt` | The lock check's call removed: four tests FAILED at `unreachable!` (both swap tests, the Unix after-the-claim leaf swap, the hard link); the leaf-link-at-the-claim test PASSED, because that refusal is in `acquire`, which this mutant leaves alone (it is `m4`). |
| `box-mutant-m1-r2.txt` | Lock compare always matches: both swap tests FAILED (`unreachable!`); the link-count and link tests stayed green, as they refuse earlier. |
| `box-mutant-m2-cleared-early-r2.txt` | `mark_home_cleared` above the lock check: three tests FAILED at "a refused home is never cleared for the shutdown marker" (both swap tests and the hard link). |
| `box-mutant-m3-r2.txt` | Path read against itself: only the decoy variant FAILED (`unreachable!`). The no-lock-file variant passes: both reads fail, and a stat failure refuses. |
| `box-mutant-m4-nofollow-r2.txt` | No-follow dropped from the claim's open: `a_lock_file_that_is_a_link_to_a_protected_lock_is_refused_at_the_claim` FAILED at its `HomeLockLinked` assertion, because the boot was still refused, but later and as `LockNotAtHome(Link)` (the message is in the log). |
| `box-mutant-m5-nlink-r2.txt` | Link-count check dropped: `a_lock_file_that_is_a_hard_link_to_a_protected_lock_is_refused` FAILED at `unreachable!("...another hard link was not refused...")`. |
| `box-clippy-r2.txt`, `box-xtask-r2.txt` | On `796c47f3f`: clippy `--workspace --all-targets -D warnings` and `cargo xtask ci`: EXIT 0. |
| `box-test-r2-1.txt`, `box-test-r2-2.txt` | `cargo test --workspace --no-fail-fast` twice on `796c47f3f`: EXIT 0, 5191 passed, 0 failed each. |

Windows requests (not run by me): `windows-cargo-request.json` (both OSes, 9 expected tests including the plain-home and link-stays positive controls and the new leaf-link and hard-link tests; the Unix-only after-the-claim swap test is deliberately not expected) and `windows-mutant-request.json` (Windows, the two new tests plus the plain-home control, to be run with `mutants/m4-nofollow.patch` and `mutants/m5-nlink.patch` applied). Both validate with `validateRequest`. The Windows leaf-link test skips when the host cannot make a file symlink (and fails under `LOOM_TEST_NO_SKIP`); the hosted runner's own result says whether it ran.

## Windows round 2: `win-r2-clean/`, `win-r2-m4/`, `win-r2-m5/`

Built by the Lead on merge `3afd08365` (rust-port `08c33a0b7` + this branch's tip `6e9ba50a3`), collected with `collect.mjs --snapshot` (clean `3065aa20e`, m4 `c31716727`, m5 `cd908761c`). The code is the round-2 code; the mutants are the committed patches `mutants/m4-nofollow.patch` and `mutants/m5-nlink.patch`, applied by the Lead.

| Run | Result |
| --- | --- |
| `win-r2-clean/` (run 49861899042) | windows-cargo EXIT=0, 13 passed, 0 failed, 0 ignored; linux-cargo EXIT=0, 14 passed; `fileSymlink=ok`, `junction=ok` on Windows. All 9 expected tests ran and passed on both OSes, including the Windows file-symlink leaf-link test, the hard-link test and both positive controls. |
| `win-r2-m4/` (run 49861898638) | no-follow dropped: EXIT=101, `failedTests=boot::tests::a_lock_file_that_is_a_link_to_a_protected_lock_is_refused_at_the_claim`, failed at `boot.rs:638` (the `HomeLockLinked` assertion: the boot was still refused, as `LockNotAtHome(Link)`, as on Linux). |
| `win-r2-m5/` (run 49861899399) | link-count check dropped: EXIT=101, `failedTests=boot::tests::a_lock_file_that_is_a_hard_link_to_a_protected_lock_is_refused`, failed at `boot.rs:660` (`unreachable!`: "a lock file with another hard link was not refused"). |

## Not covered

- Windows round 2 ran on a hosted runner whose probe reported `fileSymlink=ok`; a host that cannot make a file symlink would fail that test under `LOOM_TEST_NO_SKIP`.
- W1-W6, the symlink-farm home and `ino` 0 are residuals in the record, not tested.
- The Unix after-the-claim leaf swap has no Windows twin (a held file cannot be replaced there).
- `held_stat` takes a function pointer, not a data accessor: a deliberate layering choice, see the record.
