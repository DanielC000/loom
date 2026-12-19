# 66761a5b: a Windows `.cmd` claude starts under the pty with node-pty's command line

## Finding

A session started by the Rust daemon on Windows never booted the judge's fake engine (GitHub run 48708014179, target rust): the pty child was created and contained, and nothing from it reached the fake-engine log. The version probe worked in the same run. The judge's claude is a `claude.cmd` npm-shaped shim.

**Root cause: CONFIRMED.** `loom-pty` named the program as `CreateProcessW`'s application name AND always quoted the program token. node-pty calls `CreateProcessW(nullptr, commandLine, ...)` (conpty.cc:413) with the program quoted only when it holds a space. The review's P/Invoke matrix: for a shim path with no space, the old failure needed BOTH the non-NULL application name and the always-quoted program, and either change alone fixes it; for a path with a space only the NULL application name works, which is why a `Program Files` install needs it. Confirmed by Windows runs 48713830508 (cargo, 17 tests including the ConPTY test, EXIT 0) and 48713906696 (the start-only scenario: 3 fake-engine `boot` events). That scenario ended red on teardown ("3 stopped sessions") until card 7fe8ff98's session stop route landed; on the merged tree Windows run 48934891549 passes both it and `rest-stop-ends-a-started-session-and-leaves-no-engine-alive` (2/2, 27 checks, 0 engines outlived a stop). The test places its shim under a directory with a space, so a non-NULL application name fails it. The NULL-application-name half is PINNED: mutant m7009 (the program passed as the application name, the node-pty command line kept) FAILED that test on Windows (run 48717578730, exit code 1 where 0 was expected), and its green control is run 48717303997 (the same test passing at tip 127e00d1d).

## Decisions

- UPDATE: `CreateProcessW` gets a NULL application name and the program as the command line's first token, as node-pty does. This covers every `.cmd`/`.bat`, a pnpm-global shim and a spaced install path included. The program must be rooted (`resolve_claude_bin` returns one); `windows.rs` debug-asserts it as the caller's contract, since a NULL application name searches a bare name.
- UPDATE: `loom_pty::windows_command_line` is node-pty's `argsToCommandLine` byte for byte (vectors produced by node-pty@1.1.0 itself). It replaces a line that always quoted the program and wrapped arguments TS leaves bare. `preflight_windows_command_line` measures the same function, so its lengths equal TS's (the old +2 is gone; `docs/cutover-notes.md` row rewritten).
- `9fea4196` (keep the preflight's line the same as node-pty's quoting): UPDATE. It was recorded OBSOLETE ("Rust has no node-pty"), but the Rust line is now node-pty's quoting itself, one function used by the spawn and the preflight; only its TS-side parity test is replaced, by node-pty-derived vectors.
- VERDICT on the TS shim parser (8ddd12c6, adeb453f): TS's claude PTY spawn never calls `winCmdShimSpawnTarget`/`parseNpmCmdShim`; it is `spawn(bin, args, ...)` of node-pty (host.ts:9541). `host.ts` uses them only in `resolveCodexLaunch` (~7436, e92cd4a3, codex only). Other TS callers DO call them: the claude `--version` prewarm (usage-status.ts:117, f02250c1) and codescape/supervisor.ts:523; those are not the pty spawn, and Rust's version probe is its own path. A first attempt here ported the parser into the claude path; it is deleted. A port of those callers re-derives it from resolve-bin.ts.
- OBSOLETE for the claude PTY: the "never route a `.cmd` through `cmd.exe`" rule of 8ddd12c6; claude under TS runs through `cmd.exe` and so does it here.

## Named follow-ups

- Under a `.cmd` root, a graceful Ctrl-C can meet cmd's "Terminate batch job (Y/N)?" prompt and stall the stop. Relevant to the stop route of 7fe8ff98.
- Argument exposure to cmd.exe metacharacters (the BatBadBut class) is TS's behaviour, kept here; card e438e468 tracks it.

## Do not

- Do not name the program as the `CreateProcessW` application name.
- Do not quote the program or an argument more than node-pty does.
- Do not parse an npm shim on the claude PTY spawn.

## Not covered

- No Linux mutant can reach the NULL application name; only the Windows test does (m7009 above).
- cmd.exe's own re-parse of an unquoted `&` or `%` is TS's behaviour; the test uses arguments node-pty's quoting protects.
