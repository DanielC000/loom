# 126a7013 — a project's work directory is spelled once, folded as TS `path.join` folds it

TS: `projectWorkDir(id) = path.join(PROJECTS_WORK_ROOT, id)` (`paths.ts`). `path.join` folds `..`, `.` and repeated or mixed separators, so for an explicit `LOOM_PROJECT_WORK_ROOT=C:\w\x.\..\y` TS hands a session `LOOM_PROJECT_WORK_DIR=C:\w\y\<id>`, prints it in the manager prompt, and creates, measures and deletes that directory. Measured values: `judge/runs/126a7013/node-path-join.txt` (Node v22.16.0).

## What changed

- One builder, `loom_engine::project_work_dir(root, &id)`: the plain-id refusal (`ProjectIdRefused`) and `resolve(root.join(id))`. Every site calls it: the session env (`spawn_env::ensure_project_work_dir`), the manager prompt (`resume/fresh_prompt.rs`), and in `loom-gateway` the archive measure (REST route and the MCP `project_archive` tool, through `measure_work_dir`) and the permanent delete (`remove_project_dir`). `Env::project_work_root` stays as given (`an_explicit_project_work_root_is_kept_as_given`); only the joined path is folded.
- The fold is `loom_fspath::resolve`, not a copy: `path.join` and `path.resolve` agree on every fully qualified root the tests measure, including the trailing dot or space that nothing pops (kept) and one that a `..` pops (gone).

## The two reasons it matters

1. String parity: the env var and the prompt print what TS prints.
2. Filesystem parity: a `..` is walked by the OS differently from the fold. POSIX resolves it through a symlink (`<root>/link/../w` is the link target's parent, not `<root>/w`); Windows folds it lexically first. TS creates, measures and deletes at the folded string, so the Rust daemon, which used to hand `std::fs` the raw one, could measure or PERMANENTLY DELETE a different directory from the one the session was told about. The delete is the reason a Code Reviewer reads this change.

## Deliberate deviation: a root that is not fully qualified

`path.join` keeps such a root as written; `resolve` anchors it. That covers a relative root (`rel\a`), on Windows a rooted-without-drive one (`\w\x`, which `path.win32.isAbsolute` calls true) and a drive-relative one (`C:w\x`). The daemon anchors them (the cwd, the current drive, drive C's working directory); a session handed the TS string would read it against its OWN cwd or drive (its worktree), so TS points the session at the wrong directory. The anchored path names the directory the daemon actually made. Pinned by `a_relative_root_comes_back_absolute_against_the_daemons_cwd` and, on Windows, `a_root_without_a_drive_or_a_drive_relative_one_is_anchored`; the row in `docs/cutover-notes.md`; Node values in `judge/runs/126a7013/node-path-join.txt`.

## Do not

- Do not fold `Env::project_work_root` itself, or hand `std::fs` the raw join at a new site: route a new work-dir consumer (worker prompt, platform-lead prompt, attachment roots, gate env, the orphan scan) through `project_work_dir`.
- Do not use `join_normalized`: it answers with `/` for permission rules.
- Do not relax the plain-id refusal: an absolute id replaces the root under `Path::join`, and `..` climbs out of it. The TS joins whatever it is given; no daemon-made id is refused.
- Do not follow a link at the folded path: `remove_directory` unlinks it (`a_link_at_the_project_name_under_a_dotdot_root_is_unlinked_not_followed`).

## Verdicts on the TS records

| TS | Verdict |
|---|---|
| `5eace211` the work root never nests inside `LOOM_HOME`, and is never in `PlatformConfig` | KEEP (the root is a host env value, read raw). The default is a sibling of the home; an explicit root is not checked for nesting, in TS either (`paths.ts:109` does no check) |
| `5eace211` / `8e32605d` the delete is bounded and refuses a non-UUID id | KEEP (`remove_with`, unchanged); its target is now the folded directory |
| `8e32605d` the killing of a wedged removal | Already decided: see `docs/cutover-notes.md` (the `8e32605d` row, "KEEP, UPDATE the killing"); not re-decided here |
