# 310e1572: the claude binary, its version and the sources of a start (P8-5 3c-4b-2b-1B)

Scope: the three remaining non-env inputs of `PrepareInput` (`claude_bin`, `claude_version`, `hook_assets`) and `SpawnSources`, which composes them with Part A's env resolvers (`fc7cc11d`). Files: `crates/loom/src/spawn/{claude_bin,claude_version,sources}.rs`, `crates/loom/examples/claude_fixture.rs`, `crates/loom/src/start.rs`. TS reference (this tree's copy): `pty/resolve-bin.ts` (`resolveExecutable`), `orchestration/usage-status.ts:62-130`, `index.ts:1183`, `pty/host.ts:9648`.

## What is built

- `resolve_executable(name, &BinSearch, exists)`: pure. Empty name is `None`; an absolute name (Node's `isAbsolute` for the platform: Windows `\x`, `/x` and `C:\x` yes, `C:x` no) is returned as given; a name with `/` or `\` is `path.resolve`d against the working directory (`loom_engine::resolve`, `..` folded); otherwise each `PATH` directory in order, and on Windows each `PATHEXT` suffix in order (default `.COM;.EXE;.BAT;.CMD`, none when the name has an extension). `resolve_claude_bin(&Env)` feeds it `LOOM_CLAUDE_BIN || "claude"` and the boot snapshot's `PATH` (else `Path`) and `PATHEXT`, folded by the platform's case rule, on the blocking pool, and resolves a FOUND path against the working directory only when Node's `isAbsolute` does not accept it (deviation 11). A Windows candidate is the `PATH` entry's text, a `\` unless it ends in one, then the file (Node's `path.win32.join` for these inputs: a bare `C:` entry gives `C:\claude.EXE`, never the drive-relative `C:claude.EXE` that `Path::join` builds); a drive prefix is skipped when deciding whether a name has an extension (`C:.x` has none).
- `ClaudeVersion`: a shared cache read by `get()` and filled only by `prewarm(bin)`. The probe is `tokio::process` `bin --version`, 8 s, stdin and stderr null, stdout bounded to 64 KiB, `CREATE_NO_WINDOW` on Windows, `kill_on_drop`; on a timeout, or at once when stdout passes the cap, the child is killed AND reaped before the call returns, and on Windows its whole tree is killed first (`%SystemRoot%\System32\taskkill.exe /T /F /PID <pid>`, by pid, bounded to 5 s, the path from the boot snapshot's `SystemRoot`), so a `claude.cmd`'s real process is not orphaned. The version is the first `x.y.z` of stdout. A spawn failure, a non-zero exit, no version, an oversized output or a timeout warns (the error kind and where claude came from, `LOOM_CLAUDE_BIN` or `PATH`, never a path) and caches nothing, so the next prewarm retries. `SpawnSources::prewarm_version()` resolves the executable and prewarms from it.
- `SpawnSources::resolve(project_id, &SessionEnv)` returns `ResolvedSources { claude_bin, claude_version, hook_assets, session_env, credential_env }`. The executable, the env and the credentials are read fresh per call; the version is the cache; the hook-assets directory is remembered only once found (an absent one is looked for again). `start::build` constructs it and returns it in `StartParts.sources`.
- The boot-time prewarm CALL is NOT wired (Lead ruling, deferred to `5e4b0230`, the first session caller): `prewarm()` is built and tested, `-n` stays off until it is called.

## Deviations from the reference

1. **`PATH`, `PATHEXT` and `LOOM_CLAUDE_BIN` come from the boot snapshot** (`Env`), where TS reads `process.env` live on every call. Harmless unless something changes the daemon's own environment at runtime; not checked in TS.
2. **The probe inherits the daemon's environment**, as TS's `execFile` does; the child is the claude binary itself.
3. **A name that is not found is `None`** (the prepare step refuses it as `ClaudeBinMissing`, `62ab2499` D6); TS returns the bare name.
4. **A candidate must be a file** (`Path::is_file`); TS's `existsSync` also accepts a directory, which could never be spawned.
5. **No resolve cache.** TS caches the first hit per name and re-verifies it.
6. **The version cache holds only a probed version.** TS's usage poller's sync probe falls back to a pinned `2.1.162` and writes the same variable.
7. **`BinSearch` has no cwd field**: a separator-bearing name resolves through `loom_engine::resolve`, which reads the process cwd itself.
8. **`resolve` takes `&SessionEnv`, not `&ResolvedConfig`**: it reads nothing else of the config.
9. **A non-Unicode `PATH`, `PATHEXT` or entry is skipped** (the snapshot is read through `to_str`).
10. **The engine's dropped-`sessionEnv` note and the start warn line log `{:?}` of `loggable_dropped_key(name)`** (cut at `=` or NUL, control characters escaped); **`loom-keys` logs `{:?}` of `loggable_dropped_key(name)` at its three name sites** (`credential_env.rs`), which before logged the full name `Debug`-escaped, not cut at `=`. TS logs the raw name (`credentialSessionEnv.ts`). This closes `fc7cc11d`'s deviation 3 and the carry-overs CR minor 2 and 3; `loggable_dropped_key` moved to `loom-contract::dropped_key` and is re-exported by `loom-engine`.
11. **The result is Node-absolute, as TS.** A name or hit that Node's `isAbsolute` accepts is returned as given (a rooted Windows name without a drive, `\x`, stays `\x`; `resolve()` would add the current drive); only a hit under a relative `PATH` entry is resolved against the working directory, where TS returns the relative candidate.
12. **A non-zero exit, no version, or an output over 64 KiB is a failed probe with its own warning.** TS's `execFile` has Node's default `maxBuffer` of 1 MiB (an error) and caches silently when stdout holds no version; the Rust cap is 64 KiB, and Rust warns for the no-version case too.
13. **An empty name is `None`** (TS returns it as it is); unreachable through `resolve_claude_bin`, whose name is never empty.
14. **A Windows candidate is not normalised** beyond `/` to `\`: no collapsing of doubled separators or `.`/`..` in a `PATH` entry (Node's `path.win32.join` does); the result is then resolved, which folds those.
15. **`std::path::absolute` (Rust 1.79) is the floor the working-directory resolution needs** (`loom_engine::resolve`); the toolchain is already past it.

## Not covered

- The tree kill covers a descendant that stays in the process tree; one that detaches from its parent is not reached. POSIX kills only the direct child (a script that `exec`s is that child).
- The DROP path: if the probe future is dropped mid-probe (an abort or a shutdown), only `kill_on_drop` runs, so on Windows a `.cmd`'s real process is orphaned; the tree kill runs only on the timeout and cap paths. The detached spawn of the prewarm (card `5e4b0230`) owns that case, and `taskkill_path` being an absolute path from the boot snapshot's `SystemRoot` (not checked to exist) is carried there too.
- The real claude binary is never run; the fixture stands in for it.
- A directory-vs-file difference (deviation 4) and a non-Unicode environment (deviation 9) have no test beyond the pure ones.

## Verdicts on the TS records and guards met

- `8e08eec1` (a cached resolve is re-verified with `existsSync`): OBSOLETE. A `PATH` scan is a few stats on the blocking pool, so no cache means no stale-cache class.
- `adeb453f` (the npm cmd-shim parser): OBSOLETE for the probe. They answer Node's CVE-2024-27980 `EINVAL` on `.cmd`; Rust std (>= 1.77.2) runs a `.cmd` with its own escaping and the only argument is the constant `--version`. A real `.cmd` and a real `.exe` run on Windows in the tests.
- `8ddd12c6` (never route a `.cmd` through `cmd.exe`, because `kill()` then kills only the wrapper and orphans the real process): UPDATE. The escaping half is obsolete (std escapes safely); the orphan half is kept: a timed-out probe kills the whole tree by pid with `taskkill /T /F` before the child kill, and a Windows test (`a_timed_out_cmd_probe_takes_down_the_process_it_started`) proves the `.cmd`'s grandchild is gone (m6641, the tree kill dropped, is KILLED on Windows by that test, run 48192228107; its unmutated control is the passing `w2-3` run 48192051918). No reusable tree kill exists: `loom-pty`'s Job Object belongs to its ConPTY backend (grep of `crates/` for `taskkill|JobObject` finds only `loom-pty` and session code).
- The pinned `2.1.162` fallback writing the shared version cache: OBSOLETE (deviation 6); the usage poller, not ported here, keeps its own.
- `62ab2499` D6 (no bare-name fallback): KEEP.
- `12c6f580` (an `execFile` of a `.cmd` failed silently under a best-effort catch, so the version cache never filled): its shim-parsing fix is OBSOLETE with `adeb453f`'s (std runs the `.cmd`), and its lesson is KEEP as a test obligation: the `.cmd` case is real, and a failed probe logs.
- `e92cd4a3` (codex shim parsing): not this subsystem.

## Do not

- Do not write a fallback or guessed version into the cache; an empty cache means `-n` is off, which is correct.
- Do not probe on the spawn path; `ClaudeVersion::get` reads only.
- Do not log a path, an env value or a file's content from the probe or the resolver.
- Do not drop the kill-and-reap on a probe timeout, or `kill_on_drop`, or (Windows) the tree kill before it.
- Do not build a Windows `PATH` candidate with `Path::join`: a bare drive entry `C:` becomes the drive-relative `C:claude.EXE`.
- Do not cache an absent hook-assets directory.
