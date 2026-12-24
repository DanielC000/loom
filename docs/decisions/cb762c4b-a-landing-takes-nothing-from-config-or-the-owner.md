# cb762c4b — a landing takes nothing from git config, and nothing from the owner

A landing writes the owner's own checkout. Git config, the state of that checkout and git's own failure handling each changed what landed or destroyed the owner's work, and reported success. This holds for the solo squash and the batch fast-forward alike.

## Do not

- Do not run a merge that needs both sides in the owner's checkout. Make the tree beside it, commit it on HEAD, and only fast-forward the checkout to that commit.
- Do not drop a key of `LANDING_CONFIG`, or write a merge or cherry-pick argv outside `git/merge-args.ts`.
- Do not use `reset --merge` or `reset --hard` in the owner's checkout. Do not delete or write over a file there: the cleanup moves it aside.
- Do not clean anything while a git operation or unmerged files are open there, or beside staged content the landing did not put there.
- Do not put a command that rewrites or deletes files into a refusal. The manager asks the owner, and only the owner touches the owner's files.
- Do not treat "could not be read" as "not there": refuse, or say that it could not be read.
- Do not call staged paths unrelated to the branch without having read it.
- Do not pass git's "Please commit / stash / move / remove" lines on from a landing (`withoutGitAdvice`), and do not say "the owner has staged": after a crash it is Loom's own.
- Do not ask "is this git's own version?" anywhere but `git/own-version.ts`.
- Do not keep a commit whose tree is not the previewed one, or report a fast-forward that did not end on its target.
- Do not remove a leftover throwaway worktree on its name or place alone.
- Do not start a per-branch landing for a safety-check refusal in the canonical repository that a batch meets during assembly, at admission or at the fast-forward.
- Do not say "untouched" or ask for a rebase once the cleanup moved a file that is not the landing's version: flag it, name it and the folder, and tell the owner.
- Do not start git once per file in the cleanup, which holds the repository's landing lock, or read a planned file in one synchronous go.
- Do not hash a file's bytes after asking git for its id: a save in between would pair git's old id with the new bytes.

## Before anything is written

**Config.** `LANDING_CONFIG` (`git/bounded.ts`) is part of every canonical call, so the preview and the write read the same values. A low `merge.renameLimit` makes a delete against a rename merge cleanly. The strategy is named on every writing call: `ort` from git 2.33, `recursive` before. An unreadable version line counts as current for that call and is not remembered. The checked-out branch's `mergeoptions` are emptied per call; a branch name with `=` that has them is refused.

**The merge itself.** The tree comes from `merge-tree`, or before git 2.38 from a squash in a detached throwaway worktree under the temp folder. There the owner's hooks are off. A leftover one is removed only when it sits directly in the temp folder under our name, holds nothing but what we put there, and its marker names this repository and a process that no longer runs.

**Merge rules.** The landing is previewed a second time in an empty helper repository over the same objects, which sees only committed attributes. A different result refuses the landing, except where the two differ only in submodules and each landed entry is main's or the branch's own commit: the helper has no submodule objects, so it conflicts where git moved one forward. Where the second preview cannot be made, `merge=union` on a path git says it auto-merged refuses. A git call that `canonicalGit` refuses is not "cannot be made": the landing is refused, and a refusal about the helper repository says so.

**Signatures.** Where the repository asks for them, each branch tip is checked as git's merge would check it. `--no-verify-signatures` goes only on the commit Loom prepared itself.

**What is in the way.** An open git operation or unmerged files refuse. The solo landing refuses any staged content; the batch refuses a staged path that the landing writes. Each planned path is then looked at (`git/landing-preflight.ts`): an ignored file (also one with the branch's own bytes, which git refuses anyway), a file or link where a folder is needed (an ignored junction with nothing behind it let the squash write outside the repository), a nested repository, a folder that becomes a file while something stays in it, and a marked file with a private edit.

## After a failure

One cleanup (`git/landing-undo.ts`) for a squash or fast-forward that stopped half-way and for a commit that failed. A note taken before the write records what stood at every planned path. Only a path that was clean before goes back. Clean is what git calls clean: the filtered id or the bytes' own id (a CRLF file under `core.autocrlf` matches only by its bytes). A tracked path that was not on disk (excluded by sparse checkout, or deleted and not staged) goes back to absent, with its skip-worktree mark. Paths are read with `-z`, since git quotes names like `ä.txt`. The file there is moved by rename into a new numbered folder under `<common git dir>/loom-undone/`, then the index entry is reset and the file checked out without `-f`, with the owner's hooks off. An open operation is looked for again right before the index is touched. The disk decides what worked, and whatever still differs is named. No later attempt finishes a failed cleanup.

The result says that residue is possible when a path is left, a name could not be read, or a moved file is not the landing's version: that one may be the owner's save or a hook's change, and has its own sentence. git is asked for file ids in groups, bounded in paths and command-line length; right before each move the bytes are hashed in process, and git is asked again only for a file that changed. The executable bit is compared only where git counts it (`core.fileMode`, never on Windows).

A squash, commit, fast-forward or cleanup whose killed processes are not confirmed dead quarantines the repository. The quarantine's reason and the refusal name the paths the landing writes: the first 20 and a count of the rest.

A refusal for a signature, for the owner's files or for a result that differs from the preview is never cached. A batch whose refused fast-forward left something behind starts no per-branch landing, and is never cached either.

**A safety-check refusal during a batch's assembly.** The signature check and the rule check's `git init` run in the canonical repository. A refusal of either ends the whole batch before its gate, with no per-branch landing, under the skipReason `canonical-trust-refusal-at-assembly`. It ranks behind a quarantine and ahead of an unverified rollback, whose fallbacks the same refusal would otherwise start. A refusal in the batch worktree or in the helper repository still drops only that candidate: it is told apart by where the call ran (`inMainCheckout`), never by its message. In a solo landing the two checks run at landing time, so a refusal that first arises there comes after the gate; one that persists is stopped before it.

Every temp folder a landing makes is resolved to an absolute path (git would read a relative one from the owner's checkout), and the cleanup makes its empty hooks folder before the first move.

## Limits

- A safety-check refusal already there before a batch starts (the stranded-work check, "nothing eligible to batch") starts the solo confirms. Each is refused before its gate.
- A project bound to a subfolder where `git init` is run while the candidates are being sorted shows the refusal in calls made in the batch worktree. The solo confirms start there too, and each is refused before its gate.
- The checks and the write are not atomic. A tiny window remains in the cleanup; its result is a moved file, not a lost one.
- Between the second look for an open operation and the end of the cleanup nobody looks again. An operation the owner opens there can lose its conflict marks on planned paths only, never a file's content. When that second look does find one, the files already moved stay in `loom-undone`, and the text says so.
- Private content can end up in `loom-undone`, which Loom never empties. A program that still has a moved file open writes on into it.
- A clean filter that strips a private value hides that edit from git, and a successful landing of the file overwrites it, as a pull would.
- What the note cannot tell apart is left and named. A folder renamed in letter case only is not recognised. A file name that is not UTF-8 is neither looked at nor taken back.
- A git that ignores `--attr-source` would refuse a committed union rule. The fallback refuses any union on an auto-merged path, committed or not.
- The signature check runs the `gpg.program` of the shared config, as git's merge would.
- A nested repository without a `.git`, on a path the landing removes, is left to git.
- A throwaway worktree stays registered when its temp folder was already cleared, or its process id is in use again; `git worktree prune` covers the first.
- A hook that reformats, adds and passes still lands. The merge reports success, the branch's trust record stays where it was, and a HIGH `mainline_moved_outside_loom` alert names Loom's own commit. Not handled here.
- Hooks, filters and custom merge drivers otherwise stay as card `356538ef` left them.
- A batch cannot land while a clean filter rewrites a file it lands: its worktree's fresh files look changed to git, and it refuses before the gate.
- The older admission preflights compare `status -z` with a `diff --name-only` list without `-z`: a name with a quote, backslash or control character is missed there, and the landing itself then refuses.
- Not run: Linux (file mode, symlinks), a real git older than 2.38 (only the version line was faked), two drives, a full disk, the late range of a held branch.
