# 35625b35 — the home-lock and start-guard probes never write to the pipe they connect to

Card `35625b35` (security). The TS home-lock probe (`probeOwner`, `packages/daemon/src/home-lock.ts`; reached by the launcher through `probeHomeOwner`) and the start-guard's legacy probe (`legacyGuardHeld`, `bin/lib/start-guard.mjs`) connect as a client to a Windows named pipe (`\\.\pipe\loom-home-<sha1[0:16]>`, `\\.\pipe\loom-start-<key>`) whose name is predictable. The report was that node/libuv opens the client end without `SECURITY_SQOS_PRESENT`, so a local squatter of the name could impersonate the daemon or launcher that probes it.

## Findings

- **The premise holds at the API level.** libuv v1.49.2 (`process.versions.uv` of Node 22.16.0), `src/win/pipe.c`, `open_named_pipe` (lines 139-195): up to three `CreateFileW` calls (access `GENERIC_READ|GENERIC_WRITE`, then `GENERIC_READ|FILE_WRITE_ATTRIBUTES`, then `GENERIC_WRITE|FILE_READ_ATTRIBUTES`), all with share 0, NULL security attributes and `FILE_FLAG_OVERLAPPED`; no `SQOS` anywhere in the file. The client therefore has the default impersonation level.
- **But a pipe server can only impersonate a client it has READ data from.** Both probes only connect and read. Measured (`packages/daemon/test/home-lock-pipe-impersonation.mjs`, Windows, throwaway `loom-test-<random>` pipe, a PowerShell/P-Invoke server calling `ImpersonateNamedPipeClient` at three points): the real `probeOwner` and the real `legacyGuardHeld` both give `ERROR_CANNOT_IMPERSONATE` (1368) at every point; the positive control (a client that writes one byte) gives `SecurityImpersonation` (level 2); a confound control (connect, write one byte, destroy at once) also gives level 2, so a disconnected client does not mask impersonation and the zero for the real probes is because they never write.
- So the bug is latent, not live: the only thing keeping these probes from being impersonable is that they never send a byte.

## Decision

No native helper and no protocol change. The invariant is the defence, and it is enforced:

- `probeOwner` and `legacyGuardHeld` must never write to their socket (nor hand it to a helper, alias or stream).
- `packages/daemon/test/home-lock-probe-never-writes-guard.mjs` scans the comment-stripped body of each for `.write(`, `.writev(`, `.end(<argument>)`, `.cork(`, `.uncork(`, `.pipe(`, `pipeline(`, and any use of the connected socket variable other than its `net.connect` declaration and `.on(` / `.once(` / `.setEncoding(` / `.destroy(`. It is a member of `CHANGED_TS_TEXT_SCANNER_REPO_PATHS`.
- `home-lock-pipe-impersonation.mjs` is the behavioural backstop (it goes RED if a probe starts writing).

## Do not

- Do not add a write, a handshake or a request line to either probe (even a "hello"); it arms impersonation by a squatter of the pipe name.
- Do not widen the guard's allowed socket methods without re-running the measurement test; do not loosen it to scan only `.write(`.
- Do not "fix" this by trusting the pipe's reply: the reply is unauthenticated text (see residuals).

## Residuals (accepted)

- **A squatter can still spoof the owner reply** (a fake `{pid}` line, or none). That only affects the refusal message's pid and the `held` answer.
- **The invariant is the only defence.** A future edit that makes a probe write arms impersonation; the guard and the measurement test are what stop that.
- **Nothing is disclosed to a squatter**: the probe sends no bytes.
- **Guard blind spot:** a write reached through a deeper helper or an alias the allowed forms do not catch (a helper module the probe imports; a listener closing over something other than the socket variable). The measurement test is the behavioural backstop for those; it measures the real functions.
- **Not measured:** a different-user squatter (one principal on the test host, so the test measures the impersonation level obtained, not an actual privilege gain), and macOS/Linux (no pipe impersonation there).

## Named gap (out of scope): the squat DoS

Any local principal can create the home-lock endpoint before the daemon does. On Windows that is `\\.\pipe\loom-home-<sha1(canonicalHome)[0:16]>`: libuv binds with `FILE_FLAG_FIRST_PIPE_INSTANCE` and a NULL DACL, so the daemon's own `listen` fails `EADDRINUSE`, `probeOwner` answers `held:true` (pid null when the holder never answers), and `acquireHomeLock` throws `HomeOwnedError`: every boot on that home is refused until the squatter exits. The Linux twin is the abstract unix socket `\0loom-home-<digest>` (any local process can bind it first). The Rust port honours the same contract and shares the gap. The real fix needs a restrictive server-side DACL (a native helper holding the pipe), which is a separate, larger card.
