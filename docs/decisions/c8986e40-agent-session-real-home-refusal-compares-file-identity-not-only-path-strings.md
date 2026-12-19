# c8986e40 — the agent-session real-home refusal also compares FILE IDENTITY

The dcc09144 refusal compared canonicalised path STRINGS. On Windows an agent session can spell `LOOM_HOME` as a loopback UNC alias of a local drive (`\\localhost\C$\...`, `\\127.0.0.1\C$\...`, `\\<computername>\C$\...`, `\\[::1]\C$\...`, `\\?\UNC\localhost\C$\...`). `realpathSync.native` keeps the UNC form, so the string never equals `c:\users\<u>\.loom` and BOTH legs (account home, `LOOM_DAEMON_HOME`) passed. The home lock does NOT backstop it: HomeLock is a named pipe keyed on `sha1(canonicalLoomHome(home))` (`home-lock.ts`), and `canonicalLoomHome` keeps the UNC form, so the alias gets its OWN pipe. The bypass therefore worked even with the real daemon UP, and this precheck is the only guard before the first write (crash.log, ensureDirs, seeding). Keying the lock and the start guard on identity is follow-up card 4d5e600a.

## Rule (one predicate, `bin/lib/agent-session-home.mjs`, shared by the daemon precheck, `loom`, the supervisor and both stop commands)

1. The string compare (`canonicalLoomHome`) runs first and is unchanged.
2. On a miss, compare `fileIdentity`: `fs.statSync(bigint)` of the deepest EXISTING ancestor (`dev`, `ino`) plus the not-yet-existing tail segments (case-folded on win32).
3. Same directory = same `ino` and same tail, and: POSIX also the same `dev`; Windows `dev` equal, OR either `dev` is `0n`, OR either spelling is UNC.
4. (UNC spellings: `\\host\share`, `\\?\UNC\`, `\\.\UNC\`, `\\?\GLOBALROOT\Device\Mup\`.) A UNC spelling whose identity cannot be resolved at all (stat error other than ENOENT, or no ancestor exists, e.g. a nonexistent share) is refused as ambiguous. Only UNC; a plain local path with a stat error behaves as before.

## Why not `dev+ino` on Windows (probed on the host, temp dir)

One directory: local path `dev 0n`, every UNC alias `dev 1089859727n`, identical `ino`. A directory junction also reports the share serial for `dev` (its realpath already resolves, so the string compare caught it before). `subst` drives resolve through realpath to the real path (probed once; the test deliberately has no subst case: a host-global drive letter races across concurrent gates and leaks if the test is killed). A directory symlink needs privilege (EPERM, not probed further). Not probed: `net use` mapping.

## Residual risk

Every NTFS volume ROOT reports the same identity (`ino 1407374883553285`, `dev 0n`), so a protected home that IS a volume root (e.g. `LOOM_DAEMON_HOME=E:\`) falsely refuses an agent's `LOOM_HOME=D:\` (the safe side). On Windows a throwaway home on ANOTHER local volume whose file index happens to equal the real home's is falsely REFUSED (the safe side; the human opt-in `LOOM_ALLOW_REAL_HOME_IN_SESSION=1` exists). The rule leans on Node reporting `dev 0n` for local paths; if a future Node fills it, the "dev equal" leg still decides correctly.

## Do not

- Do not compare `dev` strictly on Windows: it differs between a local path and its UNC alias and the fix would silently do nothing.
- Do not let production pass `canonicalize` or `identityOf`; they are test seams (`identityOf: null` turns identity off, explicitly, so a weaker-comparison control still shows a miss; an injected `canonicalize` alone does not).
- Do not use `fileIdentity` for a lock or guard key; those stay on `canonicalLoomHome` (4e026f35, 0fc40bfd).
- Do not widen the fail-closed beyond UNC spellings.
