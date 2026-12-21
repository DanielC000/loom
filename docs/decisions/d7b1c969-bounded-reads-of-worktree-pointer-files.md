# d7b1c969 — worktree pointer files and the shared exclude are read bounded, non-following and regular-only

Extends `9a6776fb-bounded-reads-of-worker-writable-skill-files.md` (read it first: it added `fs-bounded-read.ts` and left this card's `.git`/`commondir` reads as an explicit open item) and sits on the same trust boundary as `3a5c5d4a`, `9300bb11`, `65d35189`.

A worker can write its own `<worktree>/.git`, and the registry entry `<common>/worktrees/<name>/{commondir,gitdir}`. Every one of those was read with a plain `fs.readFileSync`/`fs.promises.readFile`:

- a FIFO planted there blocks a synchronous `open()` forever on the daemon's event loop, so every project freezes. It also survived a restart: `classifyWorktreeIntegrity` is called by the watcher TICK (no respawn needed) and by both boot-reconcile notice paths in `sessions/service.ts`, so the daemon re-froze on the next boot until a human deleted the FIFO;
- `ln -s /dev/zero` makes the read grow until the process is OOM-killed.

## What changed

One constant, `GIT_POINTER_FILE_MAX_BYTES = 4096` (`git/repo-lock.ts`, parity with the Rust port), and `readGitPointerFileSync`/`readGitPointerFile` over the existing `fs-bounded-read.ts` helpers. Sites:

| site | policy on a refusal (FIFO, link, oversize, unreadable) |
| --- | --- |
| `resolveGitDirsSync` + its async twin `resolveGitDirs` (`.git`) | `null` |
| same two (`commondir`) | `null` — only an ABSENT `commondir` keeps the `privateDir` fallback (`472f14d1`) |
| `resolveGitMainCheckoutRootSync` (`.git`, `commondir`) | the toplevel itself, as before (a key derivation, never a trust decision) |
| `classifyWorktreeIntegrity` (`.git`) | `indeterminate`/`unrecognized-git-content`; only ABSENT is `at-risk` (`ab8b2cc6`) |
| `checkCommondirTrust`: `.git`, `<entry>/commondir`, `<entry>/gitdir` | refuse (`kind:"redirect"`), as an unreadable file already did |
| `verifyWorktreeBackPointer` `.git` link count | taken by `fstat` on a handle opened without following links or blocking, not a separate `lstat`. NOTE the gap is NOT closed: that handle is opened and closed here, while the `.git` CONTENT was read earlier by a separate bounded open in `checkCommondirTrust`, so a swap between the two opens is not caught by the link count (the content read is itself regular-only and bounded, and the registry back-pointer is compared by realpath, not by that handle). Reading content and count from one handle would need the content read moved into this function; not done. |
| `vault/versioner.ts` `resolveLeaseGitDir` (`.git`) | `null` (no lease) |
| shared `info/exclude`, via `git/exclude-file.ts` (`skills/inject.ts#hideFromGit`, `pty/codex-doctrine.ts` append) | one handle for read + `O_APPEND` write, 1 MiB cap, `nlink` 1; a refused exclude is left UNTOUCHED with a warning |
| `pruneStaleCodexDoctrineExclude` (read and the lost-update re-read) | a refused exclude is left untouched (`"error"`, warned); ABSENT is `"no-file"` |

## Callers of `resolveGitDirsSync` and what each does with `null`

None treats `null` as "safe" in a way that matters here:

- `detectShallowCanonicalRepo`: `null` falls through to a `git rev-parse --git-common-dir` probe, and refuses if that fails (`356538ef` SF4). Fails closed.
- `removeLeakedCanonicalIndexLockIfSafe`: `null` → `removed:false`. Safe.
- `hideFromGit` / codex `hideCodexDoctrineFromGit`: `null` → nothing hidden. This is the pre-existing "best effort"; an unresolvable git dir has no exclude to write.
- `PtyHost.hasLiveCodexSessionAtCommonDir`: `null` → "not live". This only gates removal of a stale exclude line, so the cost of a wrong "not live" is a prune of one line.
- `checkCanonicalIndexLockNotPresent`: `null` → `{ ok: true }`. Left as is on purpose: the check is a pre-flight that only improves the refusal message (`62c4953a`), the real git call still fails on an existing `index.lock`, and making it refuse on `null` would refuse every subdir-bound canonical repo, which is a legitimate shape.

## Known divergence from the Rust port

Rust's skills-env resolver (`loom-skills` inject/env.rs, card `64ca6729`) falls back to the private dir for a non-regular or oversize `commondir` and answers `None` only when the read itself fails. TS is deliberately STRICTER for its trust callers: a present-but-refused `commondir` is `null`. Rust should match if it ever feeds a trust decision.

## Windows findings (measured on the owner's host, Node 22)

- `fs.lstatSync` of a `\\.\pipe\<name>` path reports `isFile() === true`. A naive lstat-only regular-file check PASSES a named pipe. The check that refuses it is `fstat` on the opened handle: on a FRESH pipe server both the sync and the async reader open it and refuse as `not-regular` (pinned by `git-pointer-bounded-reads.mjs`). A pipe server serves one client instance, so any SECOND open of the same pipe fails `EBUSY` and reads as `unreadable` — an earlier measurement of `unreadable` was that busy-pipe artefact, not the real open. Do not drop the `fstat`.
- libuv reports a symlink and a junction as `isSymbolicLink()`, and also an App Execution Alias (`IO_REPARSE_TAG_APPEXECLINK`, tag `0x8000001b`, which is NOT a name surrogate). Rust refuses only name-surrogate tags, so TS is stricter for that one tag. Such an alias cannot be a pointer file (it opens `EACCES`), so this is a difference in labelling, not behaviour. Cloud-file (OneDrive placeholder) and WOF tags are not reported as links by libuv and stay readable.
- NOT verified: a real WOF or OneDrive-placeholder pointer file. `compact /exe:lzx` produced an NTFS-compressed file with no reparse point on the test host, and a WOF file needs more than 4096 bytes anyway (over the cap). The test covers the compressed non-link file only.

## Do not

- Do not read `.git`, `commondir`, `gitdir` or `info/exclude` with a bare `fs.readFileSync`/`fs.promises.readFile`/`appendFileSync` anywhere in `packages/daemon/src`; use `readGitPointerFile{,Sync}` or `appendMissingExcludeLinesSync`. A sync read cannot be given a deadline.
- Do not add a second bounded-read helper, and do not put git knowledge into `fs-bounded-read.ts`.
- Do not fold a refused (present but unreadable) pointer into "absent": only ABSENT is a vanish (`classifyWorktreeIntegrity`) or a "no indirection" shape (`commondir`).
- Do not decide "regular file" from `lstat` alone on win32: a named-pipe path reports `isFile()`.
- Do not "fix" `checkCanonicalIndexLockNotPresent`'s `null` → `ok:true` to refuse without first distinguishing a subdir-bound repo.

Test: `packages/daemon/test/git-pointer-bounded-reads.mjs`.
