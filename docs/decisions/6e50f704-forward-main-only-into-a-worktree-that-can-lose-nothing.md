# 6e50f704 — merge main into a worker's worktree, or re-cut it, only when nothing there can be lost

`git merge`, `git reset --hard` and `git restore` destroy work without saying so: uncommitted and ignored files, nested repositories, anything behind a junction, and a whole folder standing where a tracked file belongs.

## The rules

The checks live in `git/forward-preflight.ts` and `git/dirty-paths.ts`, wired into `mergeMainIntoWorktree` and the re-cut. Every read goes through the canonical checked path; a read that fails or is refused means "cannot tell", and nothing is merged, reset or aborted.

**Before a merge.** The repo is not quarantined; the worktree is on the worker's own branch, clean (Loom's injected files aside) and without assume-unchanged entries. Before a real merge **anything staged blocks**, in Loom's places too; a held branch's fast-forward is left as it is. `merge-tree --write-tree` previews, and **its exit code is the answer**, not stderr. Every path the merge would write is checked on disk. So is **every tracked path `status` reports**, main's or not: when git's checkout step fails it resets the worktree and brings back only tracked edits, so a folder standing at such a path, or a non-folder at one of its parents, blocks, and nothing there counts as Loom's own. A reuse refuses whatever is there; a confirm overwrites an ignored regular file, names it, and refuses the rest. A change only inside a submodule blocks only when the merge writes at, above or below it. Git older than 2.38 gets `-s recursive` with renames and autostash off and overwrites nothing ignored.

**The merge itself** uses a fixed strategy and an emptied `branch.<b>.mergeoptions`; `submodule.recurse=false` comes from the canonical config. `merge --abort` runs only when nothing is staged beyond the preview; what stays behind is reported.

**Before a re-cut** (`reset --hard` of a branch with no commit of its own). Every path the reset writes or restores is checked, not only what main changed. Tracked edits are discarded on purpose and named (card `13cc2300`), including those below `.claude/skills/`; a submodule whose edits or commits the reset keeps is not named. A status that cannot run means no reset, and a reset that fails half way names what it was about to revert. A skip-worktree file that is on disk blocks, wherever it is.

**What counts as Loom's own.** Only content in `.claude/skills/` and `.claude/settings.local.json` that git **positively** lists as ignored. Silence is never "ignored": `status` and `ls-files` both say nothing about files in an uninitialised submodule's folder. A folder is judged by all its content: one untracked file, or one that cannot be looked at, and it blocks.

**The disk is looked at before any advice.** Where the index holds a file or link and a folder stands on disk, the folder's content decides: move it away, leave a nested repository, remove an empty folder. It is never "modified", "skip-worktree" or "assume-unchanged". A link at or above a written or hidden path is named as the link, before anything is called "modified". Empty folders are removed innermost first with `rmdir`; no text offers a recursive delete. (A forward that already stops as "uncommitted" keeps that advice.)

**Links.** A junction or symlink no commit holds is always refused: git writes and deletes through it. A committed symlink is exempt only while `status` reports it unchanged. A tracked symlink the worker replaced by a regular file is an ordinary edit, unless the entry is hidden.

**Names that are not UTF-8.** A tracked one that git vouches for passes. An added one (shown with U+FFFD) is compared with every entry of the folder it goes into, and blocks when one could be the file git writes, or the folder cannot be read. Each unreadable run is a wildcard, matched in linear time, against the raw name or its NFC form, ignoring letter case where the file system does. On Linux git writes the byte itself, so only an entry that cannot be read either counts. Loom does not imitate git's conversion of the byte; that `\xE9.md` then blocks beside any `.md` file is accepted.

No block is needed where the file system takes names as bytes, as on Linux: the tracked name and a draft under the decoded spelling are two different names, so writing one cannot touch the other. Run on Linux with plain git 2.43 (the latin-1 byte, the odd folder, the 0x80 byte and the pattern characters, each by `reset --hard` and by `merge`, draft untracked and ignored): every draft kept its hash, HEAD moved, main landed, and main's file was written under its own byte name. The tests decide which case they are in by trying the write, not by the platform's name.

**Tests on Linux.** Outside Windows the tests' "junction" is a symlink, which `status` reports as a change of its own, so a forward is refused as uncommitted before any merge. The Linux branches of `worktree-preflight-odd-names` and `worktree-forward-review` were written from the run of `4732da92c` and were not run themselves.

**Advice texts.** A git command about a submodule is given only in three proven cases: moved forward by the worker, left behind by a merge of main, ordinary files changed inside. Everything else: leave it, report blocked, with facts. A left-behind submodule gets no command when it records submodules of its own (the update recurses, and nested ignored files are not looked at). A recorded commit that is not fetched yet cannot be read, so only the submodule's index is asked then: failing on it turned the ordinary left-behind case into "stop". No text offers a whole-tree discard. Every text that asks to restore, discard or delete says to check for a link and for a folder first. A blocked reuse gives the block's advice only.

**Staged changes: the text offers no way to unstage.** It says to commit with a plain `git commit` after `git diff --cached --stat`, and otherwise, or if the commit fails, to leave the index alone and report blocked. Every wording that helped to unstage was shown, with real git, to lose a staged version:

1. "`restore --staged` changes only the index": it drops a staged version that is not on disk (staged then edited, or then deleted).
2. "Or commit it by name": `git commit -- <path>` takes the version on disk.
3. "Unstage if `git diff` is silent": `git diff` is also silent on a path marked assume-unchanged or skip-worktree.
4. "Clear the marks first": one path that is not in the index (a staged delete, a rename's old name) makes `git update-index` give up on the whole list.
5. "Save the staged version, then unstage, path by path": `git restore --staged -- <path>` also unstages other paths, not saved yet, when a file and a folder swapped places, or when the name is a pattern (`a[1].txt` also matches `a1.txt`).

## Limits

- The checks and the write are not atomic; a worker editing between them on a confirm is not seen.
- A confirm still refuses changes inside a submodule even where the merge does not write there.
- A codex worker is given no git command, only "report blocked": it cannot write to git.
- An ignored file in Loom's places can be overwritten without being named (card `f7572502`).
- The re-cut still deletes an intent-to-add file; both names are listed (card `9a5fdcae`).
- The canonical-repo quarantine text still advises a whole-tree reset of the main checkout (card `65fce85e`).
- The landing overwrites ignored files and writes through links in the main checkout, and a batch and the confirm's squash read merge options from git config (card `cb762c4b`).
- A daemon that dies part-way through a forward leaves no record (card `ed3eb292`).
- `computeOwedLanding` reads its own `merge-tree` through simple-git, so a conflict with stderr throws; nothing lands.
- On git 2.50 and later `recursive` is `ort`; the fallback serves only gits older than 2.38.
- Refused although nothing would be lost (card `7e9e1003`): on Windows a re-cut where main removes or replaces a folder holding a tracked non-UTF-8 name (such a worktree is never clean), and a clean sparse worktree where an excluded file has such a name.
- Other readers of the uncommitted-work list leave out staged entries in Loom's places: the reused-dirty kickoff list, the dirty-worktree advice, the confirm's gate stamp, the worker's done precheck, the has-work and retained-worktree checks (cleanup may remove such a worktree; card `7ba83397`), the half-merged report, and the check for staged files beyond the preview (a file a hook stages there is dropped by `merge --abort`).
- A merge that fails on a locked file can leave a worker's edit missing without naming it (card `d27b1573`).
- A path given to git in an advice text is read as a pattern, so a name like `a[1].txt` also selects `a1.txt`; this reaches the other texts that say `git restore <path>` or `git restore --staged -- <path>`.
- Before these rules, the confirm's own merge lost a draft only for `.claude/skills/mine` replaced by a file or a symlink; elsewhere git refused.

## Do not

- Do not call `git merge` or `reset --hard` on a worker's worktree without these checks.
- Do not decide a conflict, or any answer that is an exit code, by whether git wrote to stderr.
- Do not treat a failed or refused read, or git's silence, as "clean", "nothing staged", "nothing left" or "ignored".
- Do not run `merge --abort` while files are staged that the previewed merge does not hold.
- Do not drop the fixed strategy or the emptied `mergeoptions`, and do not use `ort` or rename detection for the fallback.
- Do not write at or below a junction or symlink that no commit holds, and do not exempt a symlink by its index mode alone.
- Do not check only the paths main changed before a `reset --hard`.
- Do not answer "restore" before looking at what stands at the path.
- Do not judge a folder by its name or place; judge every file in it.
- Do not add to the staged-changes advice any command or step that unstages, restores or resets.
- Do not offer a whole-tree discard, or advise moving or removing a repository whose `.git` is a file.
- Do not add a fourth submodule case that gets a command, or advise committing one that may only be left behind.
- Do not tighten `landedAsPreviewed` to HEAD alone (the reviewed-tip queue window needs a commit on top), or loosen the reviewed-tip check that owns what it lets through (card `bbccf470`).
