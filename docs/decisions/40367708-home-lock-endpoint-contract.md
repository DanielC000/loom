# 40367708 — the home-lock endpoint contract a Rust daemon must honour

Card `40367708`. The TS daemon already refuses a second daemon on one `LOOM_HOME` (card `0fc40bfd`,
`0fc40bfd-single-daemon-home-lock.md`, `packages/daemon/src/home-lock.ts`). The Rust daemon (rust-port card
`dac52d7d`) separately holds an OS file lock on `<LOOM_HOME>/daemon.lock` (`File::try_lock`: flock on
Linux/macOS, whole-range mandatory LockFileEx on Windows). The two mechanisms cannot see each other, so a TS and
a Rust daemon could open one `loom.db`.

## Decision: option (c) — Rust adopts the existing TS endpoint

Options considered: (a) TS takes flock/LockFileEx on `daemon.lock` — rejected: Node has no flock/LockFileEx API,
Loom ships no FFI dependency, SQLite's locks are fcntl (not flock) on POSIX, so it would need a new native binding
or a lock-holder helper process on the boot path. (b) O_EXCL pid record — rejected: Rust never writes a pid and
never deletes `daemon.lock`. (c) chosen: zero TS boot change; Rust binds and probes the TS endpoint and keeps its
own flock, so either claim refuses a boot.

## The contract (what Rust must do; rust-port sibling card `6d60de67`)

1. **Canonicalise the home exactly as `bin/lib/canonical-home.mjs` `canonicalLoomHome` does** (read that file; it
   is the spec, there is no second copy): absolute path, `realpath` of the deepest EXISTING ancestor with the
   not-yet-existing remainder appended, `..`/trailing separators resolved, Windows long (8.3-expanded) form
   (`realpathSync.native` semantics), and on Windows the whole string lowercased. Never key on a bare
   absolute/`path.resolve` path.
2. **Key** = first 16 lowercase hex chars of SHA-1 over the UTF-8 bytes of the canonical string.
3. **Endpoint** from the key (`homeLockEndpoint`):
   - Windows: named pipe `\\.\pipe\loom-home-<key>`
   - Linux: abstract unix socket whose name is a NUL byte followed by `loom-home-<key>` (no file)
   - macOS/other: unix socket file `<os.tmpdir()>/loom-home-<key>.sock` (known residuals: `0fc40bfd` record)
4. **Claim = BIND (listen on) the endpoint** at boot, before any write to `LOOM_HOME` and before opening
   `loom.db`; hold it for the process lifetime. Also keep the existing `daemon.lock` flock. **Refuse to boot if
   EITHER the endpoint is held or the flock fails.** A Rust daemon that only probes gives one direction only.
5. **Holder handshake**: a connection to a held endpoint is answered with exactly one line,
   `{"pid":<int>,"home":"<home string as given to the holder>"}\n`, after which the holder closes its end.
   A prober treats: connect+data/EOF = held (pid from the JSON if parseable, else unknown); `ECONNREFUSED`/
   `ENOENT` = not held; a connect timeout or any other error = held, pid unknown (fail closed).
   On bind failure (`EADDRINUSE`) probe before refusing; a stale macOS socket file may be unlinked only after
   two probes show nobody is listening.
6. **Death semantics**: the OS releases a pipe/abstract-socket claim when the holder dies, so a killed holder never
   blocks a boot. The claim lives outside the home, so a refused boot writes nothing into it.
7. Supervisor relaunch (exit 75) needs nothing extra: the new process starts after the old one has exited.

Conformance: `packages/daemon/test/home-lock-contract.mjs` pins four derivation vectors (canonical string → key →
endpoint on all three OSes, including a non-ASCII path), the canonicaliser's observable rules, and the handshake
shape. A Rust test should assert the same four `(canonical string, key)` pairs.

## Do not

- Do not restate or re-implement the canonicalisation loosely; follow `canonical-home.mjs`.
- Do not replace the TS endpoint claim with a pid file or a `daemon.lock` flock without changing both daemons.
- Do not key on the port.
