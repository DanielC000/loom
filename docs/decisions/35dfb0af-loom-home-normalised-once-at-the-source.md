# 35dfb0af — LOOM_HOME is normalised once, lexically, at the source

`paths.ts` used to export the RAW `process.env.LOOM_HOME`. Most derived paths use `path.join` (a lexical `..` fold), but a few resolved the raw string physically: `pty/loom-home-deny.ts` (`LOOM_HOME_REAL`, the root of every agent's Edit deny rules), `mcp/attachments.ts` (the attachment refusal key), `git/merge-quarantine.ts` (`mkdirSync(LOOM_HOME)`), `vault/versioner.ts`, `ensureDirs`. For a human-booted `LOOM_HOME=<x>/link/../.loom` (link elsewhere) the data lived at the lexical dir while those protections pointed at the physical one, so they failed open. 573aedd3 only refuses that spelling inside an agent session.

## Decision

`paths.ts` exports `LOOM_HOME = path.resolve(LOOM_HOME_RAW)`: absolute, `.`/`..` folded, no trailing separator. The CLI (`bin/loom.mjs` `loomHome()`) and the supervisor scripts apply the same `path.resolve` for their own derivations, so their pid / logs / crash.log paths equal the daemon's for an ABSOLUTE `LOOM_HOME`. A RELATIVE home resolves against each process's own cwd (the CLI spawns the daemon with `cwd: pkgRoot`, the supervisor uses its own cwd argument), so launcher and daemon can still disagree there; that divergence predates this change and is not fixed here. `canonicalLoomHome` (identity: realpath, win32 case-fold) is untouched.

Every ambiguity / real-home refusal keeps reading the RAW value (`LOOM_HOME_RAW`, `loomHomeRaw()`, the supervisors' raw copy). The supervisor forwards the child's `LOOM_HOME` unchanged; the daemon normalises it itself and runs its own precheck on the raw spelling.

Side effect: `WORKTREES_DIR` / `PROJECTS_WORK_ROOT` use `dirname`/`basename`. They change only for a raw home whose FINAL segment is `.` or `..` (the basename was literally `..`, producing `…/..-worktrees`); trailing separators and interior `..` already folded to the same result. For such a home, worktrees created before the upgrade stay at the old `<home>/.-worktrees` (or `..-worktrees`) path and are no longer seen by the worktree scans (`skills/inject.ts` `path.relative(WORKTREES_DIR, cwd)`, the stale-aside scans).

## Do not

- Do not pass the folded `LOOM_HOME` to an agent-session ambiguity / real-home refusal: it erases the `..`-through-a-symlink spelling the check exists to see.
- Do not make this a realpath or a case-fold: identity stays in `canonicalLoomHome`; a physical `..` fold names a different directory than `DB_PATH`.
- Do not rewrite the supervisor's child `LOOM_HOME` env to the folded form.

Test: `packages/daemon/test/loom-home-normalised-once.mjs`.
