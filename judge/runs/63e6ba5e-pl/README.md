# Card 63e6ba5e: collect.mjs path-limit refusal

`node judge/ci/selftest.mjs` run through `judge/tools/gated-run.mjs` from a fresh `git archive` of the named commit (extract dir: `git init -q && git add -A`), on the Windows host only. Mutants edit the extracted source, never the repository.

## Round 1 (this folder), commit d442e07c2
Rule: refuse a destination inside ANY git work tree. Superseded: it would have refused a collect into Loom scratch, which sits inside the Loom home repo (the selftest only passed because it set `GIT_CEILING_DIRECTORIES`).
- `green.txt`: all passed, EXIT=0.
- `a.txt`: limit 200 to 400. RED: the drift-check assertion (the JS value no longer equals paths.rs) fails. Its at-200 failure is an ENOENT crash from the grown fixture at MAX_PATH, not an assertion.
- `b.txt`: refusal downgraded to a warning: RED. `c.txt`: copy loop moved before the refusal exit: RED. `d.txt`: `>` to `>=`: RED.

## Round 2 (`r2/`), commit bb80f6f3c
Rule: refuse only a destination inside the repository collect runs against (cwd's toplevel); another repo, or none, draws a WARNING and exits 0.
- `r2/green.txt`: all passed, EXIT=0.
- `r2/a.txt`: limit 200 to 400 in `path-limit.mjs`. RED: the drift-check assertion fails; the at-200 failure is an ENOENT crash at MAX_PATH, not an assertion.
- `r2/b.txt`: in-repo refusal downgraded to a warning: RED (the 201 refusal case).
- `r2/c.txt`: copy loop moved before the refusal exit: RED ("refusal writes nothing" cases).
- `r2/d.txt`: `>` to `>=`: RED (the exactly-200 collect is wrongly refused).
- `r2/e.txt`: in-repo test reverted to "any work tree": RED (the different-repo case).

## Round 3 (`r3/`), commit bbc51d394
Review fixes: native realpath for the destination's ancestor, the git toplevel and the git common dir (8.3 short names); the ancestor walk stops at the filesystem root; "same repository" means the same git common dir (a linked worktree counts); no case folding.
- `r3/green.txt`: all passed, EXIT=0.
- `r3/a.txt`: limit 200 to 400: RED (drift-check assertion; the at-200 failure is an ENOENT crash). `r3/b.txt`: refusal downgraded to a warning: RED. `r3/c.txt`: copy before refusal: RED. `r3/d.txt`: `>=`: RED.
- `r3/e.txt`: the common-dir comparison replaced by `true` ("any work tree"): RED (the different-repo case).
- `r3/f.txt`: toplevels compared instead of common dirs: RED (the linked-worktree case).
- `r3/g.txt`: non-native `fs.realpathSync`: RED (the 8.3 short-name case).
- `r3/h.txt`: ancestor walk without the root stop: RED. The run dies by the selftest's own 30 s `spawnSync` timeout (`ETIMEDOUT` in the FAIL line), not by an outer kill; no `RUN-TIMEOUT` or signal line in the log.

First attempt (commit 8abee5164, logs not kept): mutant g SURVIVED. The 8.3 test spelled the whole destination path in short form, so git returned the same short spelling for the toplevel and the two sides stayed consistent. The test was changed (bbc51d394) to spell only the destination's last folder with its 8.3 name, as in the reviewer's repro, and g is now killed. Its uncommitted logs were deleted before the re-run from bbc51d394. That re-run was then cut short by a host low-memory kill after `e` (no partial log was left), and f, g and h were run singly afterwards.

Not covered: Linux (the no-existing-ancestor and 8.3 cases are Windows-only and print SKIP elsewhere); the Rust side of the limit is compared by text only.
