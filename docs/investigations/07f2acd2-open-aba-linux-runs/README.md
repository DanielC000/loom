# 07f2acd2 — Linux runs of boot-home-open-aba.mjs

Run on the owner's Linux box (kernel 6.14, x86_64, node 22, better-sqlite3 bundling SQLite 3.49.2) from a bundle of the card's branch tip `6518c6c60`. Host path and username scrubbed (grep-verified absent).

- `green-with-check.log`: the check in place. 9 PASS, exit 0.
- `red-check-removed.log`: the one line `if (!message && opened) message = openedFileRefusal(...)` in `src/boot-precheck.ts` replaced by a comment (mutant), daemon rebuilt. 5 FAIL (the (2) and (3) refusal assertions), exit 1. The (1) and (3) CONTROLs still PASS, i.e. the ABA is real and only the handle check refuses it.
- The check was then restored and rebuilt: green again (the green log above is that second run).

Premise probe, same box: a Database opened through a symlink pointing at R, the link then flipped to A: `PRAGMA database_list` returned R's canonical path (not the link path); the stat of its parent matched R's dev/ino, while a path-level stat through the link now matched A's.

Not measured: Windows (JS-only cannot close it, see `docs/decisions/36d9306f-*.md`), macOS, and a real swap of a non-symlink directory inside SQLite's own realpath-then-open.
