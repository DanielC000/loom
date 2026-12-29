# e96aebf2 — git's answer about "which repo is this" is compared with the `.git` on disk

Sibling of `2bc8a1e5` (the canonical merge path). This one covers the non-canonical callers: the vault/repo containment checks, the vault committer, the companion push target and the operational-home guard. Code: `git/toplevel.ts` (the disk half), `vault/versioner.ts`, `git/writer.ts`.

## Do not

- Do not exempt a repo, commit a vault or return a push target on git's toplevel alone: it must be the folder holding the nearest `.git` walking up.
- Do not read "not a repository", a failed git or a timed-out git as "no repository" while a `.git` is on the way up, and never `git init` after anything but an affirmative no.
- Do not fold the three answers: "none", "found" and "could not be read". A `.git`, pointer or `commondir` on the folder's OWN side that is unreadable, too large, malformed or leads nowhere is "could not be checked": no commit, no init, no push target.
- Do not answer "none" for SOMEBODY ELSE'S gone pointer that named an entry `<X>/worktrees/<name>` of a git dir still there: `<X>` is its common dir.
- Do not let another's stale or unreadable repo stop a plain `<root>/.git`: it stops only git data lying elsewhere. One damaged project never stops an ordinary vault.
- Do not resolve a relative pointer or link from a folder as spelled, only from the real folder of the file that holds it.
- Do not judge only the git dir: refs and objects are written to the COMMON dir.
- Do not compare git dirs or roots by path text alone, and do not call two local drive letters the same.
- Do not parse git config to decide: git ignores `include`/`includeIf` for `core.worktree` and `core.bare`. Ask git about one named file.
- Do not add a refusal to a write that resends the stored vaultPath and repoPath. The web form does so on every save.
- Do not count any `lstat` error but ENOENT/ENOTDIR as "no `.git`".
- Do not run git synchronously where the caller can wait; only the shutdown flush may, with a short limit per call that its step budget counts.
- Do not file a durable event per tick or for one `unchecked` answer. One that repeats (5 in a row) or lasts (10 minutes) MUST become one: a silent stop is a lost history.
- Do not let anything reject out of a timer or watcher callback, and do not close a versioner's watcher or clear its alert before the new start has succeeded.
- Do not change a remedy command without running it (`test/git-toplevel-redirect.mjs`, `-remedies.mjs`), and never tell the owner to move aside a `.git` that merely cannot be read.

## Rules

### Whose git data it is

- The vault's judged common dir is compared with that of every registered repo (all projects, primary and further repos) and of the Loom home's own repo; equal is refused whatever the shape. The only exemptions for a registered repo are the two that already let a vault lie in one: a listed shared root and a vault-only project on its own repo. The push target and `GitWriter`'s guard ask the same about their own side.
- Accepted shapes: a plain `.git` folder without a `commondir` file; a real linked worktree (entry below `<common>/worktrees`, pointing back); a submodule belonging to this work tree (`core.worktree`); a separate git dir not named `.git`.
- What a commit writes (`HEAD`, index, reflog, `packed-refs`, `reftable`, `logs`, `refs/heads`, every ref `HEAD` leads through) must not leave through a link or junction. `objects` may be a link, but not into another git dir or the Loom home.
- Positive rules: `HEAD` and every step it leads through is a commit id or `ref: refs/heads/<name>`; `extensions.refStorage` is unset, `files` or `reftable`; a reftable `tables.list` line is a bare file name. `GIT_REFERENCE_BACKEND` is stripped like the other location variables.
- "git says no" about the folder's own `.git` passes for a plain folder; behind a pointer or link only when `core.bare` alone says it.
- A damaged `HEAD` in a `.git` folder is refused at once: `git init` would write over it.

### Somebody else's repo (a registered one, the home's)

| What is there | Answer |
|---|---|
| no `.git`, or a pointer to a target that is absent or on a root that does not answer | none |
| the gone target (or gone `commondir`) belonged to `<X>/worktrees/<name>` and `<X>` is there | found `<X>`, marked stale |
| `<X>` is now a `.git` pointer file | the folder holding it is asked like any repo (`commondir` followed): found, stale; a deleted target is none; otherwise unknown |
| there but refused, oversized, malformed or empty | unknown |

`stale` and `unknown` count only when the asking git data lies elsewhere than a plain `<root>/.git`. A registered path whose root is gone is not asked again in that commit; a vault with separate git data asks again before `add` and `commit`.

### The committer

- Judged on every commit: at entry, again before `add` and before `commit`; the flush judges again after `add`.
- An `unchecked` versioner retries by itself. A vault only unchecked, then and now, still gets its shutdown commit.
- Episodes are per vault and per cause, survive a restart, and a good answer clears the vault's spellings and every episode under the same governing root.
- A recovery is judged like a boot (`vaultWatchBar`). One watcher per governing root.
- git 2.55 or later words a gitfile whose git dir it refuses `gitfile does not point to a valid repository: <.git file>` (up to 2.54: `not a git repository: <dir>`). The message lists do not take the new words as a "no"; the lost-`HEAD` remedy is read off the disk when git throws.
- On POSIX the walk stops at a mount boundary as git's does, unless `GIT_DISCOVERY_ACROSS_FILESYSTEM` is set.

## What was wrong (measured through the real functions, Windows, git 2.47)

- A repo inside a listed shared vault root passed the shared-root exemption with `core.worktree` naming the root, or with a deleted or garbage `.git/HEAD` (git skips that git dir and answers from the root).
- A vault containing the project's own repo passed when git answered "no": `core.worktree` elsewhere, `core.bare=true`, a config syntax error, dubious ownership.
- A vault whose `.git` file pointed at a code repo's `.git` committed onto that repo's branch with every tracked file staged as deleted.
- A vault with its own repo and `core.worktree` naming the parent gave the PARENT as the companion push target.
- `LOOM_HOME`'s own repo with `core.worktree` elsewhere passed the operational-home guard.
- A reviewer ran the `extensions.refStorage = files://<other>/.git` attack with git 2.56.1: it moved another repo's branches. This repo's test of it skips visibly below git 2.54.

## Who is refused now, and who is not

- Saves: only a changed value or a create. A stored pair resent is judged as before.
- The committer newly stops for a vault whose own `.git` cannot be judged; a vault with an empty or broken `.git` under a listed shared root; a vault repo setting `core.worktree` to an ancestor; a vault with no `.git` below a broken one. Files stay on disk, one `untrusted-git-answer` event is filed per episode, and committing resumes after the repair with no restart.
- Accepted stops: a `--separate-git-dir` itself named `<x>/.git`; a linked worktree moved by hand without `git worktree repair`; a vault whose own `logs` folder was moved away by a link.
- Still committed: a vault repo with `core.bare=true` or an unrelated `core.worktree` (the commit lands in the vault).
- A vault in a subfolder below a repo with `core.bare=true`: not committed, no repo started. The probe for an enclosing repo fails there ("must be run in a work tree"), so it is "could not be checked" (no `blockedReason`, an event once it lasts), not the "git says no" refusal with its remedy.

## Looked at and left as they were

These only accept or refuse a repo path, and a "no" is a loud refusal: POST project, the project-create tools, `projects/rebind.ts`, `projects/repos.ts`, `projects/reference-repos.ts`. Display or advisory only: `GitReader`, `checkCommitIdentity`, the shallow-clone probe. Already checked: the canonical path (`2bc8a1e5`). `resolveTrustedToplevel` is not reused: it refuses `.git` files. `resolveGitDirsSync` and `resolveGitMainCheckoutRootSync` (`git/repo-lock.ts`) resolve pointers from the path as spelled; no check here uses them (card `00780bbe`).

## Mutant sweep

One mutant per rule, each disabling that rule, run against the `git-toplevel-*` tests and the vault family on Linux. The sweep ran on `0558edef3`; the rules of `5bbc91067` were run again on it. Every mutant that survived or did not compile was rewritten or given a test and run again. The 33 first-run survivors:

**Red on Windows only** (the rule is about something Linux here does not have):

- m10302, two drive letters differ: drive letters.
- m10307, a dead root is remembered: a drive that is not there.
- m10317, a root that does not answer is gone: a dead share.
- m10424, `tables.list` holds bare names: this Linux git has no reftable.
- m10517, common dirs compared by identity: a share spelling of the same folder.

**Test gap, closed** (test added, red with the rule disabled):

- m10118, a `.git` above a vault subfolder that git denies: a repo was started inside the vault.
- m10212, verified toplevel ignores an inherited `GIT_DIR`.
- m10309, a registered repo that cannot be identified is not "gone".
- m10315, a folder with no real path is unchecked, not without a `.git`.
- m10318, an oversized `HEAD` is not "no symref".
- m10422, a ref chain past the limit is refused.
- m10466, a registered `.git` folder with a `commondir` is compared by that dir.
- m10467, a registered `.git` that cannot be looked at is unknown.
- m10480, a pointer to a folder that is no git dir is unknown.
- m10484, m10486, a submodule's work tree or a back pointer that cannot be asked claims no other owner.
- m10488, m10489, a path or git's words cannot forge a `[loom:…]` frame.
- m10493, a reftable remedy writes git's stub (Windows: needs reftable).
- m10495, m10496, a `HEAD` that cannot be read gets no HEAD command.
- m10497, "move it aside" for a `.git` without objects.
- m10498, no command for a path a shell would expand.
- m10499, the setting search only when git denies the repo.
- m10841, a registered path that is not there stops nobody.
- m10513, an unreadable registered repo is unknown.
- m10524, a work tree that cannot be compared is unchecked.
- m10842, a collision that cannot be told does not bar watching.
- m10578, an `<X>` with no real path is unknown.
- m10584, another folder's `.git` is named although git's discovery threw.

**Equivalent today:**

- m10310, the per-judgement cache of real paths: `compare()` runs once per judgement, so no path is asked twice.
- m10316, "a refused read is never gone" in `targetGone`: without that line the root probe answers the same, unless a root is gone while its target is refused.
- m10582, the relative-pointer rule in the lost-`HEAD` remedy: its `root` comes from the walk and is real already. The judgement's own copy is red.

## Limits

- **Unregistered repos.** A vault `.git` pointing at the bare repo behind a linked worktree, or at another folder's separate git dir, of a repo Loom does not know is not caught: the disk holds no proof of who owns that data.
- A vault that is the main checkout of a repo whose linked worktree is an unreadable or stale registered project still commits on its own branch (main does too; card `177b46e9`).
- A stale project pointer that no longer names the live repo reads as "none": the whole repo was moved and only the vault's pointer repaired; a broken junction on the way to `<X>`; a second spelling of a live repo that answers to nothing (card `177b46e9`).
- A linked-worktree entry that lost its `commondir` FILE counts as its own repo (main too).
- A separate git dir with a missing or garbled `HEAD` gets no remedy text.
- A volume mounted into a folder and also given a drive letter.
- Git's location variables in the pinned commit environments (main too; card `090a648d`).
- Links or mounts made by hand by somebody with a shell under the same account.
- A drive that stays away during the whole commit.
- Cost: the walk for a registered path with hundreds of missing folders.
- Check-to-use: a setting or `.git` changed between the check and the write still wins.
