# 0fc40bfd — one live daemon per LOOM_HOME, claimed before any boot write

Card `0fc40bfd`. On 2026-11-17 a second daemon booted against the live daemon's `LOOM_HOME`. It died after ~6 s
(port already bound) but, before dying, ran the boot recovery prefix against the shared DB and flipped five
LIVE sessions to `exited` + archived, and wrote a resume-doc snapshot. The live daemon kept driving the
processes in memory, so the DB, UI and `session_transcript` disagreed with reality for ~8 hours.

Root cause: nothing proved single ownership of the home before boot began mutating it. The port bind (the only
implicit guard) comes long after the recovery prefix.

## The mechanism

`src/home-lock.ts` — `acquireHomeLock(LOOM_HOME)` is the FIRST thing `main()` does after
`installEpipeTolerantStdio()`, ahead of crash-handler install (crash.log rotation), the boot backup, `ensureDirs`,
skill seeding and `new Db()`.

The claim is a listening endpoint named after the CANONICAL home (`canonicalLoomHome`, `bin/lib/canonical-home.mjs`:
`realpathSync.native` walk-up for a not-yet-existing home, 8.3 expansion, win32 lowercase) — the SAME helper the
launcher start guard (`bin/lib/start-guard.mjs`) uses, never a second copy. It is a plain `.mjs` under `bin/` so
both the CLI and the daemon can import it; the daemon loads it at boot relative to its own location
(`<pkg>/bin/lib` when packaged, `<root>/bin/lib` in the repo) and the npm tarball already ships all of `bin/`.
A bare `path.resolve` key was the round-1 bug: a junction and an 8.3 spelling of one home produced three different
endpoints and two owners coexisted.

Endpoint by platform: Windows named pipe `\\.\pipe\loom-home-<hash>`; Linux an abstract unix socket
`\0loom-home-<hash>` (no file: no TMPDIR dependence, no stale socket, no unlink race, no path-length limit — untested
on the Windows dev host, reasoned from `start-guard.mjs`, which already ships the same primitive); macOS/other a
unix socket file `<tmpdir>/loom-home-<hash>.sock`. The OS releases the claim when the holder dies, so a hard-killed
owner never leaves a stale lock (no pidfile, no pid reuse problem). A contender whose bind fails with `EADDRINUSE`
connects to the endpoint: the holder answers with its pid, and the contender exits 1 with
`another Loom daemon (pid N) owns <LOOM_HOME>`. The claim lives OUTSIDE the home, so a refused boot writes nothing
to LOOM_HOME, the DB, `crash.log`, the backup dir or a resume-doc snapshot.

**macOS residual (accepted, not closed):** the file socket depends on `os.tmpdir()` being the same for every
launcher (a differing TMPDIR gives two keys for one home, so two owners), tmp cleaners can delete a live socket file,
and reclaiming a stale file is unlink-then-retry. The unlink path re-probes immediately before unlinking (so a live
owner that just bound it is never unlinked), which narrows but does not eliminate the race. The retry loop backs off
25 ms x attempt between tries.

Different ports, same home: still refused (the key is the home, not the port). Different homes: independent.

Supervisor exit-75 relaunch: the supervisor spawns the next daemon only after the previous child has exited, and
the OS has released the endpoint by then. `loom start` / `daemon:stable:detach` keep their port-level refusal;
this is the home-level guard beneath them.

## Do not

- Do not move any write (crash.log rotation, backup, `ensureDirs`, `new Db()`, recovery, snapshots) above the
  `acquireHomeLock` call in `main()`, and do not write anything on the refusal path.
- Do not replace the endpoint claim with a bare pidfile or a bare `process.kill(pid, 0)` check: pids are reused.
  If a pidfile is ever added it must verify liveness AND that the pid's command line is a Loom daemon on this home.
- Do not key the claim on the port; two daemons on different ports against one home is exactly the incident.
- Do not `ref()` the server or make the claim depend on anything inside LOOM_HOME.
- Do not add an env-var bypass. A test that needs two daemons uses two homes.

- Do not key the claim on anything but `canonicalLoomHome`, and do not copy that function: alias spellings (junction/symlink, 8.3, case, trailing slash) must all map to one endpoint.

Tests: `packages/daemon/test/home-lock.mjs` (incl. the alias-spelling cases; the junction and 8.3 cases go RED under the old `path.resolve` key).
