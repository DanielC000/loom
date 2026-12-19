# Round 12 fix round (card 0676103d, review d3a06c39)

- Session-log check strengthened: after the resume the scenario sends the resumed engine `FAKE:FLOOD 0 <marker>` (the fake engine prints `FLOOD-END-<marker>`) and asserts that marker line is in the log after the reopen line. The reviewer's mutant is registered as **m4063** (the session log keeps only the first pty chunk after a resume); it and m4060 are killed by that check, rule-3 confirmed, on Windows and WSL.
- `m4071` is the identity control over the round's scenarios: green on Windows and WSL.
- Boot-files setup check: on win32 a missing directory-order precondition now FAILS; it is skipped only off win32.
- Nits fixed: `const SEP = /^`, the double space in the tsv row 5.
- Windows: `win/` holds the full m4049-m4060 + m4063 + m4071 set at clean committed tip 087f25d5 (reports carry judgeSha 087f25d5, judgeDirty false); `win-*` files outside it are earlier dirty-tree runs (m4063/m4060 first kill, scenario run) and are superseded by `win/`.
- WSL (`wsl/`): fresh archive of tip c5839c47 (tree 2a76110e, 7 CR files at extract, `tree-env.txt`), built (`build-t4.txt`), 2/2 scenarios (`scenarios.txt`, the directory-order precondition skipped), mutants m4050-m4060, m4063, m4071 killed/green (`mut-a.txt`, `mut-b.txt`; m4049 SKIPPED platform). The tree has no .git, so its reports carry no judgeSha.
- Checks run: map-b1 --check, build-matrix --check, check-row-notes, check-label-length, run-mutants --check-finds (14 ids), EOL guard (after `--fix` of the working tree), privacy grep (the only hits are the scrub self-test's `fakewsl` fixture lines in one run log).
- rust-port did not move (ea785320 is an ancestor of this branch), so no merge and no TRACEABILITY.md regeneration.
- Not covered: the marker check reads that the marker follows the reopen line, not that nothing else was dropped from the log.
