# Card d666500e, sub-card A: preset prompt, preset suggestion and archived session routes

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`. Earlier rounds' logs are kept under their own names and never replaced.

| Log | What it shows |
| --- | --- |
| `routes-1.txt` | First targeted run: RED, `remote_tier` listed the three archive reads as unported. |
| `routes-2.txt`, `fmt-2.txt` | Routes green; fmt RED (nine rustfmt diffs), fixed in `fmt-3.txt`. |
| `fmt-3.txt`, `clippy-3.txt` | fmt and clippy green after the format fix. |
| `mutants-1.txt`, `mutants-2.txt` | 27 crate-local mutants `d01` to `d27`: 26 killed, `d02` an equivalent (a non-finite position cannot reach the handler: the body reader turns `1e999` into null). `d04` was a bad spec and `d16` survived in round 1; both killed in `mutants-2.txt`. |
| `slice-1.txt` | 137 rows against the TS daemon, all raw-equal; the perturbed control exits 1. |
| `scenarios-1.txt`, `scenarios-2.txt` | Round 1 RED (judge setup needed `pnpm install`); round 2 the three preset scenarios PASS on Linux. |
| `*-final.txt` | fmt, clippy, `cargo test --workspace` (1216 passed), `cargo xtask ci` on `80689bd3c` (the code of `9a22881d2`), all EXIT=0. |
| `win-cargo/`, `win-scenarios/` | The Lead's Windows runs 47597514583 (556 passed, 0 failed, junction test run) and 47597514791 (3/3), collected with `--tree` of `9a22881d2`. **They verify `9a22881d2`, the code BEFORE the fix round; the fix round's single-segment change has no Windows run yet.** |
| `*-fix1.txt` | Fix round on the commit after `9a22881d2`: fmt, clippy, `cargo test --workspace` (1217 passed, 0 failed), `cargo xtask ci` and the three scenarios all EXIT=0. `mutants-fix1.txt`: `d16` (accept any non-empty id) KILLED by two tests; `d28` (the old separator-only check) SURVIVES on Linux, as expected: the old check differs only for a Windows drive prefix. |

Forward-merge round:

| Log | What it shows |
| --- | --- |
| `win-tip/` | Windows run 47599252929 (windows-cargo, EXIT=0, 451 tests: loom-gateway 436 + 15 passed, 0 failed, junction ok) on a trial merge of the fix-round tip `07df79cc9` onto `rust-port` `54952fd69` (merge object `21348a17c`, source tree `1337a629bbb13c9494656fe2b4794011c6ad7b1f`; `docs/cutover-notes.md` was left conflicted in that tree, which cargo does not read). All four archive tests ran ok, including the `cfg(windows)` drive-prefix test. |
| `win-mutant/` | Windows run 47599253070 of the mutant `d28` (the old separator-only check, `mutant-old-segment-check-windows.diff.txt`, mutant commit `5e227bcbb`, source tree `9b7676e30a49dbfb5eb0aafa51396cf9f8d25e10`): EXIT=101, 450 passed, 1 FAILED = `on_windows_a_drive_prefixed_snapshot_id_is_refused_because_join_would_replace_the_root` on `"C:"`. KILLED on Windows. |
| `*-fwd.txt` | fmt, clippy, `cargo test --workspace`, `cargo xtask ci` on the forward-merged tip. `git diff 1337a629bbb13c9494656fe2b4794011c6ad7b1f HEAD -- crates` is EMPTY there, so the two Windows runs above tested exactly this crate code. |

`mutant-old-segment-check-windows.diff.txt` restores the old check. Only the `cfg(windows)` test can go RED with it (the old check refuses everything in the all-platform test), so the mutant SURVIVES on Linux (`mutants-fix1.txt`) and is KILLED on Windows (`win-mutant/`).

Not run on Windows: the three preset scenarios of the fix round (they ran on Linux in `scenarios-fix1.txt`; the earlier Windows scenario run `win-scenarios/` verifies `9a22881d2`).
