# 1c50ea7d — the loopback secret is written atomically, never through a link, and read strictly

`gateway-loopback.key` is the bearer credential for every non-GET `/api/*` write and every `/internal/*` route (see `9ccedbee`, `a31b18fa`). `getOrCreateLoopbackSecret` (`gateway/loopback-secret.ts`) runs on every boot.

## Defects closed

1. The EEXIST-and-still-corrupt branch did a plain `writeFileSync(path, secret)`, which FOLLOWS a link. A link at the key path to an empty file outside the home had the secret written into that file. (The first create's `wx` does not follow a link.)
2. The write was not atomic, and the reader accepted ANY non-empty content and read through links, so a partial or short key, or a key behind a link, was adopted.

## Rulings

- A link or malformed key is REGENERATED with a content-free `console.warn` (path + reason class: `link`, `not-regular`, `malformed`, `unreadable`; never the bytes). Never refused: a refusal is a persistent, one-command boot DoS (the Code Review Major 1 finding on this file). Safe because this secret has no recoverability requirement: a regenerate only stales captured browser tokens.
- Write = create-exclusive temp beside the key (`<key>.tmp-<pid>-<rand>`, `O_EXCL`, 0600) + `fsync` + `rename` over the key. `rename` replaces a link, never follows it. No hard-link no-clobber step: the home lock excludes a second writer. Best-effort directory fsync on POSIX.
- Read = `lstat`: a link or a non-regular file is "no usable key". Bounded read (<= 256 bytes, then fd-based, `O_NOFOLLOW` where it exists, fstat identity check on POSIX). Accept exactly `^[0-9a-f]{64}$` after trimming trailing whitespace.
- A valid key is returned untouched: no write, no chmod, byte-identical.
- A junction or directory symlink at the key path (win32 `rename` refuses to replace one): `lstat` must say symlink, then `unlinkSync` of the LINK ONLY and retry the rename once. Never recursive, never `rmSync`.
- **The one deliberate refusal:** a real directory (or any other non-link, non-regular object that cannot be renamed over) at the key path THROWS the rename's error, the same outcome as before this card. Nothing but a link is ever deleted or renamed aside. Planting it needs write access to the home already, and it needs a human to look.

## Behaviour change

A hand-set custom key (uppercase hex, a passphrase, a different length) is regenerated at the next boot. Saved browser tokens need one re-visit of a tokenized URL. The generator has only ever written lowercase 64-hex, so no Loom-written key is affected.

## CLI readers stay lenient

`bin/loom.mjs`, `scripts/daemon-supervisor-stop.mjs`, `scripts/linux-smoke/box-drive.mjs` still `readFileSync` + `trim`. They only send the value to the loopback daemon, so reading through a link gains an attacker nothing, and a stricter reader could report "no credential" for a file the running daemon (which holds its secret in memory) still honours. The daemon heals the file at the next boot.

## Do not

- Do not write the key with a plain `writeFileSync` on the key path (it follows a link), and do not add a `wx` fallback that throws on EEXIST (boot DoS).
- Do not make a link or malformed key a boot refusal, and do not delete anything but a link (never `rmSync`, never a real directory).
- Do not adopt a key whose `lstat` says symlink/junction (or that fails the fd checks), or accept any shape but 64 lowercase hex.
- Do not "fix" the skipped dev/ino identity check on win32: `lstat` and `fstat` give an equal ino but a different dev there, so enabling it would reject every valid key.
- Do not retry a rename before checking whether the target is a link: a junction makes win32 throw EPERM, which looks transient.
- Do not log key content, including in the regenerate warning.
- Do not drop `timingSafeEqual(` from `verifyLoopbackSecret` (`loopback-secret.mjs` pins it).

## Transient win32 rename

win32 can throw EPERM/EACCES/EBUSY on the rename while an AV/indexer holds the target. After the link check (link first, unlink once), a transient error is retried with the shared bounded backoff (`isTransientFsError`, `transientFsRetryLimit`, `sleepSync` from `write-json-atomic.ts`, reused, not copied); a non-transient error throws at once. A real directory also gives EPERM, so it loops about 1 s and then throws the same clear error (the one deliberate refusal above).

## Named residuals (neither is a gain for an attacker: both need home write access)

- A HARD link at the key path to an outside file that holds a valid key is adopted: the check is `lstat`, and there is no `nlink` check.
- win32 has no `O_NOFOLLOW`, so a file symlink swapped in between the `lstat` and the `open` is not caught there. POSIX closes it with `O_NOFOLLOW` plus the dev/ino check.

Not added on purpose: a stale-temp sweep at boot (no security value, and it would touch attacker-plantable names).

Mirrors the Rust sibling (rust-port card `7333f094`).
