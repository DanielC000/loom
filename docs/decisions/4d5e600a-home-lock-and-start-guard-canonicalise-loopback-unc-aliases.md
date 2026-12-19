# 4d5e600a — the home lock and start guard collapse a loopback UNC alias to the local drive form

Follow-up A of the c8986e40 Code Review. The home lock (`home-lock.ts`, 0fc40bfd) is a named pipe keyed on `sha1(canonicalLoomHome(home))` and the start guard (`start-guard.mjs`, 4e026f35) on the same canonical string. `canonicalLoomHome` kept a UNC spelling in UNC form (`\\localhost\C$\…\.loom` stays `\\localhost\c$\…\.loom`, never `c:\…`), so a human terminal (no agent marker, so c8986e40's refusal does not apply) running `LOOM_HOME=\\localhost\C$\Users\<u>\.loom loom start` while the daemon was up got its own pipe and a SECOND daemon on one SQLite DB and one `secret.key`.

## Decision: canonicalise, verify with file identity, never key on identity

`canonicalLoomHome` (the one canonicaliser, `bin/lib/canonical-home.mjs`) now also maps a Windows loopback ADMIN-share UNC spelling (`\\<loopback host>\X$\rest`, plus the `\\?\UNC\` and `\\.\UNC\` prefixes) to `x:\rest`, and only after confirming both name one directory: same `ino` and same not-yet-existing tail. `dev` is ignored in that check (a UNC alias reports the share's volume serial). Loopback hosts: `localhost`, `127.0.0.0/8`, `::1` / `[::1]`, every `…ipv6-literal.net` spelling of `::1` (the literal is parsed into a real address: `-`→`:`, `s<zone>` dropped, then compressed by the URL parser, so `--1`, `0--1`, `0000--1` and `0-0-0-0-0-0-0-1` are the same address), this computer's name (`os.hostname()`, `COMPUTERNAME`) compared case-insensitively, and this machine's OWN interface addresses (`os.networkInterfaces()`, IPv4 and IPv6, read at call time; LAN, virtual-switch and link-local ones reach the same admin share, measured). Own addresses are provably this machine, and the identity verify still gates every remap. The home is resolved ONCE per call (`resolveLoomHome`): the canonical key, the legacy probe key and the refusal all come from that one result, so a transient share error between two walks can never bind or probe the legacy key. The remapped candidate is re-folded through `foldLoomHome`, so key equality holds by construction. There is ONE stat walk (`fileIdentity`, in `canonical-home.mjs`, re-exported by `agent-session-home.mjs`).

Why not key the lock and guard on file identity (the card's first option):

- Measured on Windows: a local path reports `dev` 0n, so the only volume discriminator is absent locally and an `ino`-only key can collide across volumes, producing a false "home owned" refusal for a legitimate daemon on another drive.
- It changes the pipe name for every existing spelling, so a running daemon's pipe is no longer found after an upgrade.
- c8986e40 forbids `fileIdentity` as a lock or guard key.

A home spelled in local drive form gets a byte-identical canonical string and so the identical pipe/guard name as before.

Measured on the owner's Windows host (2026-12-18): `realpath.native` on a `subst` drive returns the underlying local path (no extra handling needed); a real `\\localhost\C$\<tmp>` and its local twin report equal `ino` with `dev` 1089859727n vs 0n; `\\localhost`, `\\127.0.0.1`, `\\<computer name>` (any case), `\\--1.ipv6-literal.net`, `\\?\UNC\localhost` and `\\.\UNC\localhost` all stat to the same `ino` (the last two `realpath.native` back to `\\localhost\C$\…`).

## Fail closed, and what is not covered

- A loopback UNC home that does not map (a non-admin share such as `\\localhost\myshare`, an admin share of an absent drive, an identity mismatch) is REFUSED with an actionable "use the local path" message: `acquireHomeLock` and `probeHomeOwner` throw it, `acquireStartGuard` returns `code:"ELOOPBACKUNC"`. EVERY launcher path checks `loopbackUncRefusal` up front, before any write, prints it and exits 1: `loom start` foreground (the `--no-open` OS-service path), `loom start --detach`, `daemon-supervisor.mjs` foreground (`pnpm daemon:stable`) and `--detach`. `homeOwnedByLiveDaemon` and the supervisor's probe re-throw / exit on the typed `ELOOPBACKUNC` error instead of failing open.
- A REMOTE UNC host is never remapped or refused; its aliases (name vs IP) cannot be proven to be the same machine. Residual.
- Transitional, probe-only legacy key: a daemon or launcher started by a build WITHOUT the remap holds the pre-remap UNC-string key. When the input was remapped, `acquireHomeLock`/`probeHomeOwner` and `acquireStartGuard` also probe that legacy key and refuse if it is held; they never bind it, and it is computed only for a remapped input. Delete `legacyCanonicalLoomHome` and its probes once no pre-4d5e600a build can still run against a UNC-spelled home.
- This computer's names accepted: `os.hostname()`, `COMPUTERNAME`, and `<either>.<USERDNSDOMAIN>` when that variable is set (exact, case-insensitive).
- RESIDUAL CLASS (named, not fixed): other names SMB may accept on other configurations are classified REMOTE, so a second daemon stays possible there: domain FQDNs beyond that one, `OptionalNames` / `netdom computername /add` alternates, and hosts-file aliases of this machine under `DisableStrictNameChecking=1`.
- A `net use` drive letter mapped to a loopback admin share resolves through `realpath.native` to the UNC form and is therefore covered by the same remap. This is reasoned, not measured.
- POSIX is byte-identical. Bind mounts (one directory under two mount points, two realpath strings) stay a named residual, as do macOS case-insensitive spellings (`~/.Loom`) and firmlinks.

## Do not

- Do not key the home lock or the start guard on `fileIdentity` / `ino` / `dev`; identity is only the verification before a remap.
- Do not remap a UNC spelling without the identity verify, and do not widen the remap to a non-loopback host.
- Do not bind the legacy key; it is probe-only and is computed only for a remapped input.
- Do not copy the remap into a second canonicaliser; lock, guard and the boot precheck all go through `canonicalLoomHome`.
- Do not turn the unmappable-loopback refusal into a fail-open.

- Do not parse an ipv6-literal host with a hand-written regex of "known zero spellings"; parse it into an address (a regex missed `0--1` and `0000--1`, a real bypass).
- Do not derive the canonical key, the legacy key or the refusal from separate walks of the path; one `resolveLoomHome` result feeds all three.

Tests: `packages/daemon/test/home-lock-loopback-unc.mjs` (Windows; in-process on a temp home, never boots a daemon; the UNC-dependent checks print a loud SKIP when `\\localhost\C$` is unreachable) and `packages/daemon/test/launcher-loopback-unc-refusal.mjs` (drives the refusal through every launcher entry as a bounded subprocess against a share that does not exist).
