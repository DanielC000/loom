# Card 2d4a5938: mirror primary 77c540dc (mark-stripped confusables, 648 to 744 entries) in the Rust frame neutraliser

Record: `docs/decisions/14015517-neutralise-loom-frames-on-a-projection-rust.md` (Residuals and "What the corpus is tied to" sections added). Primary reference: `d3fb24f5b`. Both generated files were regenerated with the committed scripts, never hand-edited.

Platform run: Linux (judgebox) only, `--locked`, nice 10, via `leg.sh <commit> <leg>` under `judge/tools/gated-run.mjs --remote judgebox`. Windows: NOT run; the request is `request-cargo.json` (16 expectTests, 4 filters, `node judge/runs/14015517/check-request.mjs judge/runs/2d4a5938/request-cargo.json` printed `request ok`), which the Lead pushes.

| Log | Commit | EXIT | What it shows |
| --- | --- | --- | --- |
| `g-fmt.txt`, `g-clippy.txt`, `g-xtask.txt` | `f23fef8fe` | 0 | `cargo fmt --check`, clippy `-D warnings`, `cargo xtask ci` |
| `g-test.txt` | `f23fef8fe` | 0 | `LOOM_TEST_NO_SKIP=1 cargo test --workspace --no-fail-fast`; loom_contract lib 390 tests in 36.76 s (was 45.73 s on the loaded box at 14015517's r3, so no regression; one test more) |
| `g-red.txt` | `f23fef8fe` | 101 | the new test `a_precomposed_stroke_or_hook_letter_is_escaped_in_the_slot_of_the_letter_it_imitates` against the PRE-change `frame_tables.rs` (parent commit's): all 14 cases listed as not escaped (ł Ł ø ø ŧ ŧ đ Ð ƭ ƭ ʂ ƥ ɇ ɇ). GREEN on the new table in `g-test.txt` |
| `g-mut-misbuilt.txt` | `f23fef8fe` | 0 | first mutant spec deleted table lines; the table is a fixed-length array so m6989, m6991, m6992 were MISBUILT (not kills). Kept, not cited |
| `g-mut.txt` | `5ca6a02a0` | 0 | m6989-m6992 each KILLED by the new test's assertion (`ran=1 failed=1`), control green (`ran=1 failed=0`) |

Mutants (table entry retargeted to `x`; the Rust consumer has no second-chance lookup, the table is the only place the rule lives): m6989 ł, m6990 ŧ, m6991 đ, m6992 ø.

Not covered: the 17-slot sweep and the corpus test are not part of any mutant verdict; ł/Ł/ø in the `l`/`o` slots and the stroke letters in `pasted text #` slots are covered by the one new test; Ł, Ð, ƭ, ʂ, ƥ, ɇ are not individually mutated; nothing ran on Windows.
