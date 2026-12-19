# 2bac6209 — LOOM_HOME is folded once, at `Env`, and the refusals keep the raw spelling

Port of TS decision `35dfb0af` (primary `e7763b459`). `Env` carries two values: `home_raw`, the home exactly as the environment spelled it, and `home = loom_engine::resolve(&home_raw)`, a lexical `path.resolve` (absolute, `.` and `..` folded, no trailing separator, no realpath, no case fold). Every derived path reads `home`; the agent-session refusal reads `home_raw`.

## Why

A human-set `LOOM_HOME=<x>/link/../.loom`, with `link` pointing elsewhere, names `<x>/.loom` lexically and `<x>/<link target's parent>/.loom` physically. Before the fold different consumers read that one string two ways. `Path::join` does not fold, so the database, lock, logs and scratch dirs were opened through the raw string and the kernel took the PHYSICAL reading: the data lived in `target/.loom`, and the Edit deny (`canonical_or_resolved` of the raw home, also physical) named the same directory. The protection did NOT fail open for the database. What disagreed:

- the `LOOM_DAEMON_HOME` stamp: the raw `<x>/link/../.loom` was handed to a child, which canonicalised it to the lexical `<x>/.loom` while the daemon lived in `target/.loom` (a relative stamp was also resolved against the child's own working directory);
- the Bash guard hook: `settings.rs` already folded the home (`resolve`) before encoding it, so it protected the lexical directory while the data was physical.

With one folded string, the data, the deny roots, the stamp and the bash guard all name the same directory (the lexical one). The pre-fix log `prefix-red-deny-at-5bb36c86a.txt` therefore shows a disagreement, not a fail-open: the deny rules named `target/.loom/loom.db` while the folded readings (guard, stamp as a child sees it) named `<x>/.loom`. It is left as it was.

The raw value must still reach the refusal: the fold erases the `..` through a link that the ambiguity rule of card `ec926dbf` (TS `573aedd3`) inspects. Today the refusal's own comparison (`canonical_home`) folds first, so for the comparison raw and folded give the same answer; what only the raw value gives is the spelling the refusal echoes, and the input `ec926dbf` needs.

## What changed

- `Env::home_raw` (new, documented "refusals and prechecks only") and `Env::home` (folded). `project_work_root` defaults from the folded home; an explicit `LOOM_PROJECT_WORK_ROOT` is kept as given, as in TS.
- `real_home::refusal` reads `home_raw` for the comparison and the echoed text.
- A Windows `LOOM_HOME`, or explicit `LOOM_PROJECT_WORK_ROOT`, with a segment ending in a dot or a space is REFUSED in `Env` (`EnvError::TrailingDotOrSpace`). String parity with Node is not filesystem parity: Node creates `loom.` literally, `std::fs` creates `loom`, so a Rust daemon would write the data to one directory while every `join` and the bash guard named another (and a trailing space or `..` cannot take the home lock at all). Do not "fix" this by dropping the dot or by verbatim `\\?\` I/O without a card of its own. Judged by `a_refused_windows_home_never_creates_a_directory` and `a_windows_home_or_work_root_with_a_segment_ending_in_a_dot_or_space_is_refused`. The first drives the real `boot::prepare` whenever `Env` does not refuse and then lists the directory, so a removed refusal (mutant D) and a refusal checked after something created the home (mutant F: `create_dir_all` ahead of the check in `Env`) both die on the listing. The order in `main` itself (`Env::read()` before `boot::prepare`) is still pinned by no test. The check reads the FOLDED path, for the home and for an explicit `LOOM_PROJECT_WORK_ROOT` (kept as given), so `C:\w\x.\..\y` boots as in TS; a bad segment that survives the fold is refused, and the error names where it came from: `LOOM_HOME`, `LOOM_PROJECT_WORK_ROOT`, `USERPROFILE` or `the user home directory` for the default home, or `the working directory` when a relative spelling took the segment from the directory it was resolved against. Accepted difference: an explicit `\\?\` verbatim `LOOM_HOME` with such a segment is also refused (TS boots there).
- `loom_engine::resolve` is Node's win32 `path.resolve` as a string: `std::path::absolute` (`GetFullPathNameW`) strips a trailing dot or space from a segment and Node keeps it, so `C:\data\loom.` gave the wrong siblings and stamp; a UNC or device prefix written with `/` is rewritten with `\`. Accepted differences: lower-case drive-relative `c:` answers `C:\`, and `\\?\UNC\...` and `\\?\C:` spellings differ. The OS is now asked only for the head a path lacks (cwd, a drive's cwd, the current drive); every segment is appended as written. Every caller of `resolve` ports a TS `path.resolve` (`Env`, `canonical_home`, the NUL scan root, the canonical-root resolver, `claude_bin`, the claude config project key and its `..` walk, the bash-guard home, the transcript project key), so the parity fix is in `resolve` itself. The project validators in `loom-setup-host` and `loom-gateway` keep their own `resolve(&str)` copies with the same `std::path::absolute` defect; they were another crate's code and were not changed here (CLOSED by card `647839e6`: the setup-host copy now delegates to `loom_fspath::resolve`, the crate `loom_engine::resolve` now comes from).
- Every consumer already read `env.home`, so none changed: boot dirs, home lock, backups, loopback key, git-sentinel dir, settings and scratch dirs, `ProjectDirs`, the reserved-home seed, the manager-barred check, `PrepareCtx.loom_home` (and so the Edit-deny root and the stamped `LOOM_DAEMON_HOME`).
- Not ported yet, so nothing to change: attachments, `merge-danger-latches`, `merge-quarantines` and the vault versioner's home check. They inherit `env.home` when they are ported.

## Verdicts on the TS records

| TS | Verdict |
|---|---|
| `35dfb0af` fold once at the source, refusals read the raw value | KEEP |
| `35dfb0af` the launchers (`bin/loom.mjs`, the supervisors) apply the same `path.resolve` | OBSOLETE: the Rust binary has no launcher or supervisor |
| `35dfb0af` a relative home resolves against each process's cwd, so launcher and daemon can disagree | OBSOLETE for the same reason: one process folds against its own cwd |
| `35dfb0af` WORKTREES_DIR / PROJECTS_WORK_ROOT change only for a home ending in `.` or `..` | UPDATE: `std::path` already drops a final `.`, so only a final `..` moves in Rust (`sibling_of` on `<h>/..` named `<h>/-worktrees`) |
| `35dfb0af` do not make the fold a realpath or a case-fold | KEEP: identity stays in `real_home::canonical_home` |
| `35dfb0af` do not rewrite the supervisor's child `LOOM_HOME` | OBSOLETE: no supervisor |
| `paths.ts` stamps the folded home as `LOOM_DAEMON_HOME` | KEEP, pinned by `the_daemon_home_a_child_is_stamped_with_is_the_folded_home_of_a_dotdot_spelling` |

## Do not

- Do not pass `Env::home` to a refusal or an ambiguity check; read `Env::home_raw`.
- Do not make the fold a realpath or a case-fold.
- Do not derive a path from `home_raw`.

## Platform note

Windows folds `..` itself before the filesystem sees a path, so the link-then-`..` disagreement is POSIX only; the Windows tests are non-regression plus the verbatim and drive-relative spellings the fold keeps lexical.
