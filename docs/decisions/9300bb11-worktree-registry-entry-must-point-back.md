# 9300bb11 — a worktree's registry entry must point back at that worktree (round 7 of 3a5c5d4a)

Extends `3a5c5d4a-canonical-git-commondir-trust.md`. Read that and `356538ef-canonical-git-isolation.md` first: same canonical-git trust boundary, same "not a sandbox" model.

## The gap

`checkCommondirTrust` (`git/bounded.ts`) verified that a worktree's `.git` FILE leads to a real, non-symlink entry exactly one segment under `<main>/.git/worktrees`, whose `commondir` is `../..` and resolves to the main `.git`. It never read the entry's own `gitdir` file, so a SIBLING's entry satisfied every check. A worker controls its own worktree, so it could repoint its `.git` at another worker's entry; a daemon-side git write run "in" that worktree (commit, merge, status) then acted on the sibling's branch and index. Measured: with A's `.git` rewritten to `gitdir: <B's entry>`, `git rev-parse --abbrev-ref HEAD` in A printed B's branch.

## The fix

After the existing `commondir` checks, `verifyWorktreeBackPointer` reads `<entry>/gitdir` and requires it to name this worktree's own `.git` FILE:

- Same strict grammar as the `.git` pointer: strip all trailing CR/LF, refuse leading/trailing whitespace, an embedded CR/LF, an empty value, a `.`/`..` segment outside a leading `..` run, and a drive-less rooted value on win32.
- A relative value (git >= 2.48) resolves against the ENTRY's directory by raw concatenation, never `path.resolve`.
- Equality: `realpath.native` of both sides, case-folded on win32 (so separators, drive-letter case and trailing `/.git` forms all compare equal).
- NO file-identity (`dev`+`ino`) fallback. A first version used one to prove equality when the realpath strings differed; Code Review proved it a bypass: a worker replaces its own `.git` with a HARDLINK of sibling B's `.git` (content `gitdir: <B entry>`), B's entry names `B/.git`, the strings differ but dev+ino match, so the check passed and git in A acted on B's branch while B's own pairing stayed intact (nothing failed closed). Identity here widened a PASS; c8986e40 uses identity the other way, to widen a REFUSAL, which is safe. Realpath plus the win32 case-fold already cover slashes, drive-letter case, 8.3 names, junction ancestors and subst/mapped drives; Loom forces absolute gitdirs and writes none itself.
- Defence in depth: a worktree whose own `.git` FILE has `nlink > 1` (lstat) is refused — a real worktree's pointer file has exactly one link.
- One shared parse+resolve helper (`parseGitdirPointerValue`) serves BOTH the `.git` pointer and the back-pointer, so the grammar cannot drift. It also refuses a UNC value unless the root the value is compared against is itself UNC AND the value sits on that root's own `\\server\share` (card b4aec6af): realpath on an attacker-chosen `\\host\share` can block the event loop for the SMB timeout. "Itself UNC" is decided from that root's REALPATH form, never the raw string, because a repo on a mapped drive (`Z:\repo`) is written by git-for-windows and libuv as `//server/share/...`: the `.git` pointer is judged against `realpath(trustedMainRoot)`, the back-pointer against `realpath(<worktree>/.git)` (`realSelf`, computed before the parse), so a main repo on a local drive with the worktrees on a mapped drive works. The share compare is two whole segments (server, share), ASCII case-insensitive (non-ASCII server/share is refused, so U+212A KELVIN SIGN and similar full-Unicode folds can never equate two hosts), never a prefix match, so `//srv/share` does not admit `//srv/sharex/...`. Device forms (`\\?\UNC\...`, `\\.\UNC\...`) never normalise to a share and stay refused; alias forms (`\\localhost\C$`, `\\?\GLOBALROOT`) stay refused under a non-UNC root.
- A `.git` FILE whose content does not start with `gitdir: ` is refused, like an unreadable one (card b4aec6af; git itself rejects it as an invalid gitfile).
- An `lstat`-confirmed `.git` FILE that cannot be READ is refused (it used to return ok); git would fail on it anyway.
- A refused pointer value is echoed JSON-quoted, so an embedded CR/LF cannot put worker text on a second line of the reason (`describeGitFailure` keeps only line 1).
- A MISSING `gitdir` file REFUSES. Measured on git 2.47.0.windows.2: with the entry's `gitdir` deleted, `git status` and `git commit` in the worktree still work, but `git worktree list` omits it and `git worktree prune -n -v` reports "Removing worktrees/<name>: gitdir file does not exist" — git itself treats it as prunable. Every Loom worktree comes from `git worktree add`, which always writes the file, so a missing one is never a legitimate Loom state.
- Refusal is `kind:"redirect"`, i.e. `CanonicalGitCommondirRefusal` with the existing "needs HUMAN escalation, do not retry" rendering. No new alert channel: that refusal text is the surface.

Callers it covers: everything through `canonicalRaw`, i.e. every `canonicalGit`/`killableCanonicalRaw` call whose `repoPath` is a worktree and which supplies a `trustedMainRoot` (e.g. `git/worktrees.ts` worktree-scoped helpers, `sessions/service.ts` `classifyRetainedWorktree`). Advisory-read call sites with no `trustedMainRoot` return before the FILE-shape walk and are not covered, as before.

## Limits / residual

- **This raises the bar for an accidental or naive repoint. It does NOT stop an attacker with write access to the shared `.git`.** The check proves the pair (`.git` file, entry) agree; it cannot prove the entry is the one Loom created for this worker. A worker that rewrites BOTH A's `.git` and B's entry `gitdir` consistently moves the pairing (B's own next call then fails closed, but A's does not). The per-worktree identity pin (card 65d35189, `65d35189-worktree-identity-pin.md`) closes the consistent-pair rewrite and a rename-swap of the entry directories for any worktree Loom recorded, NOT anything that changes what A's own entry contains (a `git checkout --ignore-other-worktrees`, a HEAD write, moving entry contents; see its Limits); a worktree with no record (cut before that card, never backfilled) is still only as strong as this check.
- **The worktree DIRECTORY replaced by a junction/symlink** (POSIX: `mv wa wa.old && ln -s ../wb wa`) used to pass every check here, because `<repoPath>/.git` realpaths to WB's own `.git`. Closed by card 65d35189: `repoPath` itself is lstat-ed and a link at the root is refused.
- **The "no identity fallback" rule is not testable alone.** The hardlink tests (8a)/(8d) pin the `nlink > 1` refusal and the realpath-string comparison JOINTLY; either alone refuses them. Its RED is the pre-fix tip (`negative-control --ref` at the identity-fallback commit), not a mutant of the current tree.
- **TOCTOU.** The check reads the files, then git runs later; a worker can change the pairing between the two. Same accepted residual as the rest of the canonical-git trust model: see 3a5c5d4a and 356538ef ("Residual and NOT hardened here").
- **The UNC refusal is a STRING check on the pointer value.** A symlink that points to a UNC path, or a dead server for the compared root's OWN share, still reaches the synchronous `realpath` and can block it; this only keeps a value that is textually UNC from being resolved under a non-UNC root, or on a different share than the root's.
- **DFS.** git's literal `\\domain\dfs\...` share versus `realSelf`'s final `\\fileserver\share\...` differ, so the share compare fails closed: a false refusal on such an install (not measured). A non-ASCII server/share name is likewise a false refusal.
- Fixtures: hand-built registry entries in `canonical-git-commondir-refusal.mjs` ((6), (7) control, (15a)) now carry a `gitdir` back-pointer, as a real `git worktree add` writes.

## Do not

- Do not treat a missing `gitdir` file as "git would cope" — git does cope for status/commit, which is exactly why the check must not defer to it.
- Do not compare the two paths as raw strings or by `path.resolve` — compare realpaths (case-folded on win32).
- Do not add a file-identity (`dev`+`ino`) fallback to ANY equality that can produce a PASS: a hardlink of a sibling's `.git` satisfies it (the reviewed bypass). Identity may only ever widen a refusal.
- Do not key the back-pointer's UNC allowance on the main root or the worktrees dir: it follows `realpath(<worktree>/.git)`.
- Do not give the `.git` pointer and the back-pointer separate parsers; extend `parseGitdirPointerValue`.
- Do not resolve a relative back-pointer against `repoPath` or the process cwd; it is relative to the entry directory.
- Do not add an alert channel or a new refusal subclass for this: it is one more shape of the existing commondir redirect.
- Do not read this as closing the shared-`.git` write-access model (see Limits).
