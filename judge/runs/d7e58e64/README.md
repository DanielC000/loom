# Card d7e58e64, sub-card C2: the bundled profile catalogue and the reset, update-diff, merge-preview and adopt routes

Legs run through `judge/tools/gated-run.mjs --remote judgebox` with `leg.sh <commit> <leg>`; logs are scrubbed `.txt`, earlier red rounds are kept under their own names. Linux only (the judgebox); the Windows run is the Lead's.

| Log | Commit | What it shows |
| --- | --- | --- |
| `fmt-1.txt` | first code commit | RED: rustfmt diffs in the new files (fixed by `cargo fmt`). |
| `clippy-1.txt` | the format commit | RED: `Adopt` clashed with the preset `Adopt` re-export in `loom-store` (renamed `ProfileAdopt`). |
| `clippy-2.txt` | the rename commit | RED: `large_enum_variant` on `ProfileAdopt::Adopted` (boxed). |
| `clippy-3.txt`, `clippy-4.txt` | the box commit | RED: `expect()` and then `panic!` in a test-file helper of the integration golden test (moved to a lib test later). |
| `clippy-5.txt` | the result-returning golden | EXIT=0. |
| `test-1.txt` | `83ca443a6` | RED: one failure, C1's `a_created_profile_answers_201_in_the_reference_order_and_reads_back_with_bundled_last` asserted the all-`bundled: false` stand-in this card replaces; its assertion now follows the name. Every new test passed. |
| `slice-1.txt` | `83ca443a6` | RED: 150 of 151 rows equal; ONE row differed: `POST reset` of a profile whose snapshot is the text `null` answered 500 here and 200 in the reference (decision D4: a reset writes before it reads the snapshot). Fixed by `04f6d6096`. |
| `clippy-6.txt`, `test-2.txt`, `xtask-1.txt` | `04f6d6096` (code-final) | `cargo clippy --workspace --all-targets --locked -- -D warnings` EXIT=0; `cargo test --workspace --locked` EXIT=0, 1637 passed, 0 failed (31 test binaries); `cargo xtask ci` EXIT=0. |
| `slice-2.txt`, `slice-compare.mjs`, `slice.sh` | `04f6d6096` | 151 rows against the TS daemon, all raw-equal; the perturbed control exits 1. The Rust binary is built IN-TREE. |
| `mutants-1.txt`, `mutants-2.txt`, `mutants.json` | `04f6d6096` (`mutants-1.txt`), `7f8e96bcd` (`mutants-2.txt`; `crates/` is identical to `04f6d6096`, but the whole tree is not: `7f8e96bcd` also carries `mutants.json`, the cutover notes and the `clippy-6`, `test-2`, `xtask-1`, `slice-2` and `mutants-1` logs) | 33 crate-local mutants `d01` to `d48`, all KILLED, each by a named test in the log, with a green control per filter (20, 3, 12, 34 tests). `mutants-1.txt` shows `d07` and `d16` as BAD-SPEC (a multi-line anchor does not match the archive's line endings); `mutants-2.txt` re-runs them on single-line anchors: both KILLED. |

Merged tip (after `git merge rust-port` brought in the agent routes and the connections card; conflicts in `error.rs`, `lib.rs`, `tier.rs` kept both sides), commit `cdbe974d2`: `clippy-7.txt` EXIT=0; `test-3.txt` EXIT=0, 1799 passed, 0 failed; `xtask-2.txt` EXIT=0; `slice-3.txt` 151 rows all raw-equal, perturbed control exits 1. The mutants were NOT re-run on the merged tip (the mutated files and their tests are unchanged by the merge).

Windows: `win-f0e6e9631/` is hosted run 47619724138 on `f0e6e9631` (tree `52670ed2`), collected byte for byte: `windows-cargo` EXIT=0, 1787 passed, 0 failed, 0 ignored.

What the slice covers: the list and the single read with their REAL state (nothing stripped), one planted row per bundled name (14) with the update diff, the merge preview and the reset answer of each, every stored base snapshot text after the resets (the catalogue's key order and bytes), the Dev state matrix (pristine, customized, update, both, base unset), snapshots the reference throws on (`null`) or reads as defaults (a string, an array, a number), every refusal for an unknown id and a user-made name, a clean adopt, a conflict in nine body shapes, each side taken, three conflicts at once, the reach of a reset and an adopt with the slice agents bound (the event rows too), a heavily edited rig reset, a REST-created profile with a bundled name, bad bodies and the missing secret.

What it does not cover: the text of a `JSON.parse` error for an unparseable snapshot (status only); a codex provider bound to a stored Connection; the four seed-dependent scenarios (`rest-bundled-profile-state-update-diff-merge-preview-adopt-and-reset-follow-a-planted-base-snapshot`, `profiles-edit-reset-and-adopt-guards`, `db-profile-delete-reset-and-assignment-leave-agents-spawnable`, `rest-profiles-seeded`), which need the boot seeding of card `004abb12`. No judge mutant (`m5360` to `m5379`) is used: no scenario of this card is reachable yet.
