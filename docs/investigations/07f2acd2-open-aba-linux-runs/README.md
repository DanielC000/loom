# 07f2acd2 — Linux runs of boot-home-open-aba.mjs

Run on the owner's Linux box (kernel 6.14, x86_64, node 22, better-sqlite3 bundling SQLite 3.49.2) from a bundle of the card's branch tip `6debfffe88`. The box home path, username and any IP were grep-verified absent from both logs. They are `.txt` because `*.log` is gitignored.

- `green-with-check.txt`: the check in place. 13 PASS, exit 0.
- `red-check-removed.txt`: the one line `if (!message && opened) message = openedFileRefusal(...)` in `src/boot-precheck.ts` replaced by a comment (mutant), daemon rebuilt. 8 FAIL (the refusal asserts of cases (2), (3), (5) and (6)), exit 1. The (1) and (3) CONTROLs still PASS, i.e. the ABA is real and only the handle check refuses it.
- The check was restored afterwards (`git checkout` of the file).

Premise probe, same box (earlier round): a Database opened through a symlink pointing at R, the link then flipped to A: `PRAGMA database_list` returned R's canonical path (not the link path); the stat of its parent matched R's dev/ino, while a path-level stat through the link now matched A's.

Case (6), MEASURED on the box: a `loom.db` that is itself a symlink to another directory stores the leaf-resolved path, so the parent is not the pinned home and the boot is refused (accepted as unsupported; remedy in the 36d9306f residuals).

Not measured: Windows (JS-only cannot close it, see `docs/decisions/36d9306f-*.md`), macOS, and a real swap of a non-symlink directory inside SQLite's own realpath-then-open.
