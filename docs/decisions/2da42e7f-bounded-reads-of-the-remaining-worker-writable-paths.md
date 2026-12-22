# 2da42e7f — the remaining worker-writable reads (and two writes) go through `fs-bounded-read.ts`

Extends `9a6776fb-bounded-reads-of-worker-writable-skill-files.md` and `d7b1c969-bounded-reads-of-worktree-pointer-files.md` (read them first: the helper, the recipe and the "one helper, never a second" rule come from there). A worker can write its own worktree, its own branch ref and anything in the shared `.git`; every site below used a plain `readFile`/`readFileSync`/`writeFile`/`cpSync` on such a path.

A planted FIFO blocks a synchronous open forever (the whole daemon's event loop) and pins one libuv threadpool thread per async open (the default pool is 4: four pinned threads stall every async fs call in the daemon). A `/dev/zero` link or a sparse multi-GB file is read whole.

## What changed, and each site's failure policy (kept, not new)

| Site | Was | Now | Cap | On a refusal |
|---|---|---|---|---|
| `git/worktrees.ts` `readRefSha` / `readHeadSha` (polled worker-diff cache key, merged-map scan, boot-reconcile Pass A `readBaseSha`) | async `readFile` of `<private>/HEAD`, `<common>/refs/heads/<b>`, `<common>/packed-refs` | `readBoundedRegularFile` | 4 KiB loose ref / HEAD, 32 MiB packed-refs | a loose-ref refusal falls through to packed-refs; a refused packed-refs is `null`; a refused HEAD is `null` (`readBaseSha("HEAD")` degrades to `"-"`). The old catch-all mapped every failure to the same. **A symlinked HEAD/ref is refused, not followed** (accepted by the owner's Lead; modern git writes regular files). |
| `pty/codex-doctrine.ts` `pruneStaleCodexDoctrineExclude` | fixed-name `exclude.loom-tmp` written by async `writeFile`, then by-path `chmod` | `writeNewFileExclusiveSync(tmp, data, 0o666, exactMode)` | `GIT_EXCLUDE_MAX_BYTES` (read side) | any create failure -> the existing `"error"` outcome, done-marker not stamped, retried next boot |
| `pty/codex-doctrine.ts` `injectCodexDoctrine` read of `<cwd>/AGENTS.md` | sync `readFileSync` on the spawn path | `openRegularNoBlockSync({followLinks:true})` + `readFdBoundedSync` | 256 KiB | absent = first spawn (write). Any other refusal = treated as repo-owned: **never overwritten**, logged, doctrine skipped. A link to a regular file is still read through (a repo's `AGENTS.md` is often a link to `CLAUDE.md`). |
| `injectCodexDoctrine` tmp `AGENTS.md.loom-tmp` | plain `writeFileSync` | `writeNewFileExclusiveSync` | - | existing catch: rm tmp, log, return |
| `removeStaleCodexDoctrineArtifact` read of `<cwd>/AGENTS.md` | async `readFile` | `readBoundedRegularFile` | 256 KiB | absent -> `skip-foreign`; any other refusal -> `skip-error` (fail closed: never delete) |
| `git/worktrees.ts` importer scans (`scanTestImporterClosure`, `scanDirectDistImporters`) | `readFileSync` per test `.mjs` | `readBoundedRegularFileSync` | 2 MiB | the existing `{ok:false, kind:"harness-config-unavailable", reason:"could not read <path> while scanning ..."}` verbatim (fail closed) |
| `mcp/repo-read.ts` `repo_read_file` / `repo_grep` | `statSync` then async `readFile` | `readBoundedRegularFile` (on the realpath `resolveWithin` already vetted) | 25 MiB | read: `file not found` / `not a file` / `file too large (N bytes > CAP cap)`; grep: skipped `stat-failed` / `too large (...)` / `read-failed` |
| `mcp/attachments.ts` `cheapImageDimensions` | bare `openSync(path,"r")` | `openRegularNoBlockSync`, then a 64 KiB probe read | - | `null` (dimensions unknown; the attachment is still stored) |
| `skills/inject.ts` `wouldPlaceFingerprint` | `fs.cpSync` into a `mkdtemp` under the shared `os.tmpdir()` | `copyTreeExclusiveSync` (the same as real placement) | - | any throw -> `null` ("can't confirm": the caller keeps the dir) |

`writeNewFileExclusiveSync` gained an optional exact mode applied with `fchmod` on the CREATED fd (never a by-path `chmod`, which follows a link swapped in after the create); omitted, it is byte-identical to before.

## Premises that did not survive reading the code

- The test-importer scans only ever run inside a **killable child process** (120 s timeout), so a FIFO there never froze the daemon: it delayed the merge-gate reduction until the timeout and then failed the diff closed. A FIFO also cannot be committed, so a gate worktree checked out from git cannot contain one. The fix is cheap and kept, severity LOW.
- `cheapImageDimensions`'s path is the **stored copy** under `<LOOM_HOME>/attachments`, not an asker-supplied path (the asker path is vetted by `copyAttachmentWithCap`'s dev/ino check).
- `wouldPlaceFingerprint`'s probe dir is a fresh random-named `mkdtemp` dir, so the planter must already own it; the change mostly makes the probe copy what real placement copies.

## Site 8 (report only): the `.claude/skills` link and the prune `rmSync`

`injectSkills` resolves the target through `resolveSkillsTargetDir` (`skills/inject.ts` ~:507-516), whose `escapedAncestor` check (~:475) realpaths `.claude` and `.claude/skills` and refuses before any write when one resolves outside `cwd`. An in-tree link is allowed. The prune loop only removes a DIRECT child of `targetDir` (`path.dirname(target) !== targetDir`, ~:1552) and only after the fingerprint gate (`matchesRecordedFingerprint`, ~:1560); the `rmSync` itself is ~:1566 (and the dead-session sibling ~:1341). The realpath check and the later `rmSync` are separate path resolutions: a junction swapped between them is a TOCTOU, and the fingerprint gate reads through the same swapped path from a worker-forgeable sidecar. Not fixed here; filed separately by the Lead.

## Do not

- Do not read or write a worker-writable path in these files with a bare `readFile`/`readFileSync`/`writeFile`/`writeFileSync`/`cpSync`/`openSync(path,"r")`; use `fs-bounded-read.ts`. A sync read cannot be given a deadline, and an async open of a FIFO cannot be cancelled.
- Do not add a second bounded-read or exclusive-write helper; extend the one (additive, default unchanged).
- Do not treat a refused `AGENTS.md` as "no file" in `injectCodexDoctrine`: that overwrites a repo's own file. Absent is the only "write" case.
- Do not "fix" `readRefSha` to follow a symlinked ref or HEAD without an owner decision: it was accepted as refused/unresolved.
- Do not by-path `chmod` a worker-plantable tmp after creating it; apply the mode with `fchmod` on the created fd.
- Do not read the exact-cap boundary in characters: `AGENTS.md`'s marker contains a multi-byte dash (tests build the boundary file in BYTES).

Tests: `git-ref-bounded-reads.mjs`, `codex-doctrine-bounded-io.mjs`, `importer-scan-bounded-reads.mjs`, `repo-read-bounded-reads.mjs`, `attachment-dimensions-bounded-read.mjs`, `skills-wouldplace-exclusive-copy.mjs`.
