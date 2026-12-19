# Evidence, card 5ed7a04b (crate-test coverage form for the B1 tools)

Platforms: Windows (this host, every check and selftest) and Linux (judgebox, node v22, `gated-run --remote`, LF tree plus a stand-in `v0.32.0` tag holding exactly `git archive v0.32.0 packages/daemon/test`, the repo's own reference tests kept in the tree). The tools are node only; no cargo was run, and nothing here runs a Rust test (it only checks that a named one exists).

Scripts: `box.sh <40-hex sha> <log>` uploads the archive and runs `legs.sh` (seven checks, then `--list`) through `gated-run`; `mutate-rust-tests.mjs` seeds the one-line bugs of `fix-round2-mutants.txt`.

## Logs

| Log | What it shows | Status |
| --- | --- | --- |
| `check-row-notes-before-list.txt`, `check-row-notes-before.txt` | `check-row-notes --list` and the plain run BEFORE the card: 728 pinned rows, 100 incomplete, 0 strict (CR bytes differ from a fresh run only through the EOL fix) | baseline |
| `check-row-notes-after-list.txt`, `check-row-notes-after.txt`, `fix-round-check-row-notes-after-list.txt`, `fix2-win-list.txt` | the same after round 1 and the two fix rounds: identical to the baseline ignoring CR | current |
| `selftest-green.txt`, `map-b1-check.txt`, `build-matrix-write.txt`, `build-matrix-check.txt`, `b1-rounds-selftest.txt`, `check-label-length.txt`, `eol-guard.txt` | round-1 results | history |
| `selftest-red-proof.txt` | the round-1 finder: ten seeded bugs against the round-1 `rust-tests.mjs`. SUPERSEDED: that file was rewritten, its patterns no longer exist; replaced by `fix-round2-mutants.txt` | superseded |
| `crate-coverage-negative-controls.txt` | by-hand refusals of four bad `crate-coverage.tsv` tables (round 1) | history |
| `crate-coverage-selftest-green.txt`, `crate-coverage-selftest-red-proof.txt` | the committed `crate-coverage-selftest.mjs` and four seeded bugs, all RED (fix round 1) | current |
| `fix-round-selftest-on-prefix-code.txt`, `fix-round-selftest-green.txt` | fix round 1: the new selftest against the round-1 tools (10 FAIL) and after the fix | history |
| `fix-round-win-*.txt`, `fix-round-linux-judgebox.txt` | fix round 1 legs on Windows and judgebox | history |
| `fix-round2-mutants.txt` | 18 seeded one-line bugs in `rust-tests.mjs` and `check-row-notes.mjs`, each run against `check-row-notes-selftest`: all RED, then restored. Includes the reviewer's M2b and M6a, and M15 (a Rust error hard only in a strict round) | current |
| `final-round-mutants.txt` | final round: 32 seeded one-line bugs (every earlier one, plus N1 ancestor gate, N2 comments and multi-line attributes, N3 blanking of comments and strings, lint cfg_attr, `#[path]`, main.rs parents, N4 roots, R10 outer inline gate, hardness of a bad endpoint), all RED, then restored. Supersedes `fix-round2-mutants.txt` | current |
| `final-round-census.txt` | `census.mjs` over `crates/`: 2023 tests, 1980 accepted, 43 refused (genuine platform gates) | current |
| `final-win-*.txt`, `final-linux-judgebox.txt` | the seven checks on Windows and on judgebox for the final round | current |
| `fix2-win-*.txt` | fix round 2 on Windows: map-b1 --check, build-matrix --check, check-row-notes, check-row-notes-selftest, b1-rounds-selftest, crate-coverage-selftest, check-label-length | current |
| `fix2-linux-judgebox.txt` | fix round 2 on judgebox (all seven checks, then `--list` line count and sha256) | current |
| `check-finds.txt` | `run-mutants.mjs --check-finds` exits 2 (19 NON-UNIQUE FIND, e.g. m94, m189, m2235, m2345). PRE-EXISTING at the base `f228545b5` with a built dist: byte-identical at base and at the round-1 tip on fresh built trees on judgebox (RPR 02f349a2). Not caused by this card | pre-existing |

## Rules the tools now enforce

A row citing `Rust <crates/..rs>::<fn>: L..` is validated on every round row, whatever its disposition and round. The cited fn must be a `#[test]` / `#[tokio::test]` found by a lexer-plus-line scan (comments and literal contents blanked, multi-line attributes joined). It is refused when: it is `#[ignore]`d; any `#[cfg]` on it, on an enclosing inline `mod`, on the `mod x;` line that declares its file, or a file-level `#![cfg]` of its file or of any ancestor file is not `test` / `any(.. test ..)`; a `#[cfg_attr]` is not lint-only; a cfg line cannot be parsed; the module is `#[path]`; or its file is not reached by a top-level `mod x;` from a crate root (src/lib.rs, src/main.rs, src/bin, top-level tests/; not benches/ or examples/). A Rust-clause error or a covered-by-crate error fails `check-row-notes` in EVERY round; strictness governs only the assertion-accounting rule. `covered-by-crate` needs a pinned row, a Rust clause and no scenarios. Named limits (in the `rust-tests.mjs` header): duplicate fn names resolve to the first, a macro-generated or macro-body test is not found, an attribute after other tokens on a line is not read, the lexer approximates literals, `file::name` does not say which module, and nothing runs the test.

## Open

- Round 2 (this card) recorded `skills-provenance-integrity` (111 assertion sites) and `skills-bundled-name-collision-repro` (84 sites) as `covered-by-crate`, `pinned in part`, in `judge/traceability/b1-fsgit-round16.tsv`: 44 of 111 and 31 of 84 sites are asserted by named Rust tests (crates loom-skills, loom-mcp, loom-gateway), each read against its TS line; the rest are named under `Not asserted:` with a specific reason. The first round-2 tip (39 and 39) was corrected after review RPR b7c49910: a forced-doctrine inject test was wrongly cited for the deliver-all withholding (card d75b088d), and the MCP and gateway tests that do cover some REST and `skill_write` lines were missed. Logs: `r2-*.txt` (first tip), `r3-*.txt` (corrected). The round-15 row of `skills-provenance-integrity` (card 6e5ffcfe, prose citing 42 sites, no Rust clauses the tool could check) is superseded by it, and the shadowed `b1-review.tsv` line of the collision test is deleted. No cited test is cfg-gated. Logs: `r2-*.txt`. Not recorded: every other row of the round-A table in `judge/runs/2d868448/README.md`; round B (card 6e5ffcfe) uses the same form.
- `sameRow` in `b1-rounds.mjs` now compares the disposition too, so two rounds of one family that differ only in disposition count as superseded; two FAMILIES whose latest rows differ only in disposition are now flagged as disagreeing. No real row is affected (map-b1 and build-matrix --check are unchanged).
- Census of the real tree (`census.mjs`, `final-round-census.txt`): 2023 `#[test]`/`#[tokio::test]` fns under `crates/`, 1980 accepted, 43 refused, all of them genuine platform gates (cfg(unix) 20, cfg(windows) 12, file-level `#![cfg(windows)]` 5, gated `mod posix;`/`mod procfs;` 4, cfg(not(windows)) 1, cfg(target_os) 1), 0 false refusals; 57 of 57 tests under `src/**/tests/` accepted. A refusal message shows the cleaned line, so a string inside a cfg predicate reads as blanks.
