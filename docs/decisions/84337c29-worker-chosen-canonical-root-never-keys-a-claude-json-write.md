# 84337c29 — a worker-chosen canonical root must never key a `~/.claude.json` write

## The gap (and its accurate size)

A worker owns its worktree's `.git` FILE, the private gitdir it names, and that dir's `commondir`. The spawn
path (`pty/host.ts` `createPty` → `ensureTrusted`, `pty/claude-config.ts`) derived the "canonical key" from
that chain with `resolveGitMainCheckoutRootSync` (`git/repo-lock.ts`), which does no identity or existence
check. `<wt>/.git` → `<wt>/fake`, `fake/commondir` = an absolute `<other>/.git` therefore made the canonical
key `<other>`.

**Narrower than the card first said.** In the TS daemon only ONE write lands under the canonical key: the
external-CLAUDE.md-import decline pair `{hasClaudeMdExternalIncludesApproved:false,
hasClaudeMdExternalIncludesWarningShown:true}`, and only into an undecided entry. Trust
(`hasTrustDialogAccepted`) and the MCP keys (`disabledMcpjsonServers`, `enabledMcpjsonServers`,
`enableAllProjectMcpServers`) are written under `key = path.resolve(cwd)`, the daemon-chosen spawn cwd, never
the worker-chosen key. So a planted root created/merged a `projects["<other>"]` entry that silently declines
external `@import`s for any later session in `<other>` (including the owner's interactive one) and added
unbounded junk keys. It granted no pre-trusted folder and no enabled MCP server. The Rust daemon is separate.

## The fix

- `claudeCliProjectKeyVerified(dir, trustedMainRoot?)` (`pty/claude-config.ts`) is what `ensureTrusted` uses for the
  canonical key. It has ONE post-condition, decided on ONE observation (no re-resolve after the shape check): it
  returns either the CANONICAL form of the daemon's OWN `trustedMainRoot`, or the PLAIN spawn-cwd key (`path.resolve(dir)`),
  never anything derived from the worker-writable tree (pointer text, an ancestor `.git`, a junction alias, a
  case or 8.3 spelling). The 'trusted' string comes back only when the single resolved root equals
  `trustedMainRoot` (realpath, case-folded on win32) and, for a pointer-shaped `.git`, `checkCommondirTrust`
  also passes.
- An UNSET `trustedMainRoot` always returns the plain key (for a session whose cwd is its repo root that equals
  the toplevel anyway).
- Round 1 left a dir-shaped / absent `.git` branch that re-resolved from scratch: an empty `.git` dir planted in an
  ancestor (or a dangling junction as the worktree's own `.git`) won the key, and a dir<->file swap between the
  shape check and the resolve returned a decoy. Both are closed by the post-condition above.
- `SpawnOpts.trustedMainRoot` was removed (no production caller): `PtyHost.createPty` asks its
  `getTrustedMainRoot(sessionId)` resolver, which `index.ts` wires to `trustedMainRootForSession`
  (`projects/resolve-repo.ts`): the project's repo for the session's OWN `repoKey`, through
  `defaultTrustedMainRoot` (`git/bounded.ts`; a subdir-bound repo goes through its durable pin, never verbatim).
  One resolver at the single `createPty` chokepoint covers fresh, resume, fork, recycle and boot spawns.

## Accepted degrades (security over the dialog hang)

For these LEGIT layouts the daemon cannot verify the root, so the decline is written under the PLAIN key, but the
CLI still reads the canonical key: the external-@import dialog can still HANG such a spawn. This is accepted.

- A bare / `--separate-git-dir` worktree (not a `<main>/.git/worktrees/<name>` layout; a regression against
  pre-fix behaviour). `claude-config.mjs` pins it.
- A project bound to a LINKED WORKTREE (card ec4afbe9, unsupported today; `boundRepoIsWorktree`).
- A project rebound after the worktree was cut (the trusted root no longer equals the cut-time root).
- A subdir-bound repo with no live pin: `defaultTrustedMainRoot` returns the subdir itself, so the resolved root
  fails the equality check and the key is the PLAIN key (not via an unset root).
- A removed `repoKey`: the resolver returns unset (fails closed), so the key is the plain key.

An ALIASED binding is NOT a degrade: project create stores `repoPath` verbatim (trailing separator, `\.`,
lowercase drive, a junction). The equality check compares realpaths, and the returned key is the canonical form of
the daemon's value only (on-disk-case realpath, forward slashes, no trailing separator), which is what the CLI
reads, so the decline still lands where the CLI looks. The canonical form is derived from `trustedMainRoot`,
never from the resolved root or the pointer text.

Out of scope: `vault/versioner.ts` and `vault/shared-roots-seed.ts` call the same unverified resolver for
keying/collision decisions, not trust writes; tracked by card 29089bb4.

## Scope

This closes the daemon-as-deputy write only. A worker with Bash can still write `~/.claude.json` directly: no
deny rule covers that file today.

## Do not

- Do not let `ensureTrusted` follow a pointer chain on the resolver's word alone, and do not treat an unset
  `trustedMainRoot` as "trust the walk".
- Do not pass a project's bound `repoPath` verbatim as `trustedMainRoot` (a subdir-bound repo): use
  `defaultTrustedMainRoot`.
- Do not write the decline (or anything) under a worker-derived key on a refusal: use the plain spawn-cwd key.
- Do not return the resolved root (the worker's spelling of it) on success: return the daemon's own `trustedMainRoot` string, and never re-resolve after the shape check.

Tests: `claude-config-planted-canonical-root.mjs` (planted chains, back-pointer, unset root, legit worktree),
`claude-config-canonical-key-postcondition.mjs` (ancestor plant, dangling junction, junction/case/8.3 spellings, the
equality check alone, a deterministic dir<->file swap, `trustedMainRootForSession`, `createPty` wiring). Each guard
was RED-proved with `negative-control --mutant`.
