# 44f067d2 — the Rust real-home refusal also compares FILE IDENTITY

Rust sibling of primary `c8986e40` (`bin/lib/agent-session-home.mjs`, record `docs/decisions/c8986e40-*.md` in the primary repo), on top of `18ee9e32`. The string compare in `real_home::refusal` (`canonical_home`) keeps a loopback UNC alias (`\\localhost\C$\…`, `\\127.0.0.1\C$\…`, `\\?\UNC\localhost\C$\…`) as its own spelling, so it never equals `c:\users\<u>\.loom`. After a string miss `refusal` now compares the identity of the two directories (`real_home/identity.rs`).

## Rule

1. The string compare runs first and is unchanged.
2. On a miss, `path_identity` = the deepest EXISTING ancestor's `{dev, ino}` (`loom_pty::file_stat`, which follows links and aliases) plus the not-yet-existing tail segments (lower-cased on Windows).
3. Same directory: same `ino` and tail, and POSIX the same `dev`; Windows `dev` equal, OR either `dev` 0, OR either spelling is UNC.
4. A UNC spelling whose identity cannot be resolved is refused as `Ambiguous(UncUnresolvable)`. Only UNC; a plain local path with a stat error behaves as before.
5. Both protected homes are checked: `<account home>/.loom` and `LOOM_DAEMON_HOME`.

Measured on a Windows host (`judge/runs/44f067d2/probe-identity.txt`): Rust's `GetFileInformationByHandle` reads ONE serial and ONE file index for a local path and every loopback UNC spelling, whereas Node reports `dev` 0 for the local path. The Windows leniency is kept regardless, so Rust decides like TS on every spelling and on a runner that behaves like Node.

## Do not

- Do not use `path_identity` for a lock or guard key. Those stay on `canonical_home` (the lock-key work is card `4d5e600a`).
- Do not compare `dev` strictly on Windows: it differs between a local path and its UNC alias on some hosts (Node), and the fix would silently do nothing. `same_directory_on(.., true)` carries the leniency.
- Do not widen the fail-closed beyond UNC spellings.
- Do not give production an identity function or canonicaliser of its own: `refusal` and `check` fix `path_identity`; the `identity` parameter of the private `decide` is the test-only seam.
