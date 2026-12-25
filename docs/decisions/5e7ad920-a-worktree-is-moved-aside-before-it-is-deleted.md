# 5e7ad920 — a worktree is moved aside before it is deleted, and a later try looks again

A removal that got stuck was retried later with no look, so whatever somebody had written into the folder in between was deleted without a word.

## What was found (run on win32, before the change)

- `rmdir /s /q` against a folder with a process standing in a subfolder deleted everything it could, `.git` included. The dirty check reads a folder with no `.git` link as clean, so adding that check to the retry would have changed nothing.
- That case exits fast, so it was never put on the wedged list: the periodic worktree sweep and boot Pass B deleted the remainder later as a dead leftover, with no look at any age.

## The design

1. `removeWorktree` moves the folder into `<worktrees root>/.loom-removing/<ms>-<8 hex>` with one rename and deletes only the moved copy. A failed rename changes nothing on disk. The `.git` link file is dropped from the moved copy, because a later cut of the same card gets the same admin record name.
2. The move is retried after 0.25, 0.5, 1 and 2 s. Unless a human forces, EVERY try is preceded by a look (`keepBeforeMove`), then by `abortIfClaimed`. After a last failed try the folder is listed as wedged with `whole:true` and retried by the wedge sweep and boot.
   - Before the first try: the dirty check (uncommitted work, or a status that cannot be read, keeps the folder), since the nested-repository scan and the process reap lie between a caller's own check and the move. A landing and a later try have just looked, so this adds no git call to them. Ignored files are not read here: a dying helper that writes a log would keep an ordinary landing's folder.
   - Before each further try: the git operation probe, then the look of 4. Anything found, or a look that fails, ends the tries and keeps the folder without counting an attempt. Run with a real process: without the look, what it saved while it held the folder was moved and deleted with no word.
   - A commit made on the branch between tries does not keep the folder. The compare-and-swap then keeps the branch, held, and the manager is told that the commit did not land.
   - A batch folder whose tries all fail is listed like any other: no session row leads to it.
   - At the give-up the entry is marked `gaveUp` (an entry parked for another reason never is) and the manager is told once, counted only when a session got it. A confirm then makes one real try, with the looks; so does `forceRemoveWorktree:true`, whose answer names what a look found. That holds for any parked folder, marked or not (the folders given up on before the mark have none): the path refusal and the overlap check run first on that way, and neither goes past an open git operation. A try that fails leaves it parked, now marked. An entry whose folder has been cleared is dropped, its landed branch by compare-and-swap.
   - The confirm a manager calls (`confirmWorkerMergeTracked`) answers a repeat from a verdict cache. While the folder is LISTED, given up or not, it serves no cached MERGED answer (`rerunInsteadOfServing`, reason `parked-folder`): the call runs for real, without force. Run with the cache: the confirm the give-up note asks for made no try, and its note said to force, which removed a person's `.env`. A cached rejection is still served; a cached answer about a listed folder, a batch's too, names no force. While a removal of that folder is running the cached answer IS served: run beside the sweep, a confirm could meet the landed branch just deleted and answer `merged:false` with a `merge_rejected` event. A confirm that was already past that question when the removal started can still do so (a repeat says merged again).
   - Every forced removal, of a listed folder or not, takes the look and the open-operation read before it moves anything, and names what goes in the log and in the answer. It goes all the same, so its words are its own: nothing is "kept", and a HEAD nothing holds is named by its commit id, with the `git branch` that brings it back.
   - No text about a parked folder says Loom removes it by itself; it names the confirm without force, and says to look at commits made since the landing first, because that call lands them (refusing them is card `5b0ffa29`).
   - Deleting a landed branch after its folder went can fail to read git, or git can still list the branch as checked out (a prune that failed; somebody who checked it out elsewhere). The entry then stays, with `landed`, and a later sweep tries again; a spawn on the card is refused meanwhile. Under a repository quarantine the spawn is refused before any git call, so the entry stays too: run without it, the entry was dropped and, once the quarantine was cleared, the next spawn reused the landed branch.
   - HEAD off its branch keeps the folder only when no branch and no tag holds its commit, or that cannot be read (`headReached`; remote-tracking refs do not count). The status read that already runs says whether HEAD is off its branch, so an ordinary removal pays no git call for it.
   - A look that throws is a look that could not check: entry, note, and `landed` at a landing.
3. Once moved, the worktree counts as removed even if deleting the copy stuck. The trash pass (boot and the periodic worktree sweep) takes only names of the exact shape above, plain directories, never a link. It does not look inside: the move was the decision and nobody is given the path.
4. A LATER try (the path is listed, or has no `.git` link) looks first (`lookBeforeRetry`), unless a human forces. The looks between tries (2) are the same look; at a first try they compare with the time taken before anything was looked at:
   - with `.git`: one `git status` with ignored entries. Work that keeps the folder: anything it reports except a plain deletion, HEAD off its branch (the note says its commits need a branch and HEAD its own one), and ignored files, and doctrine files the work filter drops (`AGENTS.md`, `.claude/`), outside `node_modules` whose modify, create or change time is after the first try. A copied file keeps its old modify time and a moved one its old create time, so all three are read.
   - without `.git`: any file newer than the first try, else than the last session activity at the path. With no time to compare with, any file keeps it. Under `node_modules` the change time is not read: the shared package store moves it.
   - With `.git` naming an admin entry that is PROVABLY gone (the predicate the operation probe uses), git can never answer, so the folder is judged like one without `.git`. Run before this: a listed folder in that state was kept for good, and its note promised a removal that could not happen. Any other unreadable state stays a failed look.
   - A listed folder is not thereby one git ever called clean: it can be listed for a commit nothing holds, or after a forced removal whose move failed, and then its unsaved work is OLDER than the first try. Such an entry is marked `notClean` (set when a git look finds HEAD off its branch and when a forced removal's move fails; taken off when a look through git finds nothing to keep). Where times judge (no `.git`, or the admin entry gone) a marked folder is kept while any file is in it, and its note says so. The status read keeps comparing with the first try. A forced removal judged by the first try's time says that older unsaved work could not be told.
   - Entries are also written after a look that found nothing to keep (the move then failed), and for the batch folder and the dist-importer check's folders, which Loom cuts for itself, with no look at all. A look that throws at a first try lists the folder without the mark; a gone admin entry does not make it throw.
   - A look that fails keeps the folder. None of this counts an attempt, so a kept folder never reaches `needsHuman`.
5. A kept folder gets a note to the owning manager's live successor, else any live manager of the project; it is stored as told only when a session got it. It names the files and says to move them out; it never suggests deleting, because the reader may be an agent and the files may be a person's.
   - File names are chosen by whoever writes into the folder and git's error text can quote them: each is masked, cut, then neutralised (`showName`). At most 10 names, then the number of the rest; the look keeps no more.
   - At most one note per folder in 24 h, and none for the same set again. A look that failed is keyed by that fact, not by its words. Otherwise a process writing a new log file every hour, or an error carrying a time, would send a note every 45 minutes for ever.
6. A landing whose folder stays keeps its branch checked out, so the delete is skipped. The entry remembers branch and landed tip; whoever removes the folder later deletes it by compare-and-swap. The retained view measures such a branch against the landed tip. A landing's warning says what the look found.
   - `git worktree list` always names the main checkout, so `listCheckedOutBranches` throws on an answer without one; every caller reads that as "checked out".
   - An entry written before `landed` existed gets it from the confirm that finishes the landing, at an open operation too; without it the next spawn got the landed folder with a person's staged file.
   - A git operation open in a LANDED folder keeps it and keeps the entry, marked `heldForOperation`: the sweep makes no try (so reaps nothing there) until the operation has ended. Run, with the entry dropped as for any other folder (`fba7a773`): a re-spawn after the operation was ended got the folder with a person's file in it.
7. A re-spawn on a card whose `whole` folder is UNLANDED reuses it. A LANDED one refuses the spawn and says what the folder holds. Run, with the reuse in place: the branch kept the worker's commit that main has only as a squash, the reviewer's diff showed the landed file as new, and a file a person had staged after the landing was committed by the next worker and put on main. The new worker was only told the changes came from "a prior hard-stopped (or rejected-merge) attempt". `worker_revive` was not affected: it cuts the follow-up card's own folder. If the folder was cleared away by other hands, the stale record and the landed branch are dropped before the cut.

The price: a held folder now stays whole on disk until its holder is gone (card `1008e305` measured about 278 MB of `node_modules` in one), where a stuck delete used to empty most of it. And a dying helper that writes an ignored file between two tries leaves that landing's folder kept, with a note, until the file is moved out: the safe direction.

## Measured

- Rename fails for: a process standing in the folder or below, any open file (with or without delete share), an open directory listing, `fs.watch` on a subfolder.
- Rename succeeds for: a watcher on the folder itself, a loaded `.node` or running `.exe` (the delete of the moved copy then sticks), a memory-mapped view with its file handle closed.
- A rename took 6 to 26 ms on 18,000 files.
- A real pty with a stand-in program, through the real landing: with no helper or attached helpers the folder moved at the first try. A DETACHED helper standing in the folder kept it for 456 to 790 ms more, until the existing reap of orphaned descendants killed it; without that reap it never moved.

## Not covered

- A write during a look, after the look has passed that file, or between the look and the move; or within 16 ms after the time mark (file stamps run a few ms ahead of the clock). One look, measured on one win32 host with 2,000 tracked files, took 80 to 200 ms with 20,000 or 100,000 files in `node_modules` (git does not enter it) and 270 to 340 ms with 3,000 other ignored files as well, which the look walks.
- A write under `node_modules` in a folder that still has `.git`, from the first try on, however long the folder stays listed: it is deleted.
- Ignored files at the first try: a person's `.env` written before a landing goes with the folder, with no word (card `62318c9a`).
- Edits git's status hides (`skip-worktree`, `assume-unchanged`) (card `62318c9a`).
- A landed folder kept at its first landing as dirty or for a git operation (found at the first look or between tries) is not listed, so a re-spawn reuses it (card `5b0ffa29`).
- A removal that keeps nothing: a forced one (it looks only to name what goes; an ignored file older than the first try, or than the last session activity, is not named), and the folders Loom cuts for itself (the batch folder's own tries, the dist-importer check).
- A wedge entry as written before `landed` existed, dropped by the sweep (not by a confirm) for an open operation: nothing there knows that the branch landed.
- A commit made on a detached HEAD that HEAD has left again: only the worktree's own reflog holds it, and that goes with the folder. main loses it the same way. (Losing a commit on the detached HEAD the folder still stands on, at a landing or a first removal, was older than this card too: run on main.)
- A writer through a memory-mapped view writes on into the moved copy, which is deleted.
- Forged modify, create and change times.
- A new empty folder.
- A folder that is NOT listed and whose admin entry is gone is still kept by the first look ("status could not be read"), with no entry, so nothing retries it and no note is sent.
- A repository half restored, or another one put at the same path, can look "provably gone" though the admin entry is only not there.
- A given-up folder whose admin entry is gone does not go by the plain confirm its note names: the dirty check before the look answers "unknown".
- The `notClean` mark also comes off when only times judged and the folder held no file but `.git`, which is harmless.
- Releasing a folder that has not landed for an open git operation drops its entry, and the mark with it.
- POSIX renames a held folder, so the first removal there behaves as before. Not run on Linux.
- The nested-repository scan still skips `node_modules`, `dist` and `build`.
- A forced removal whose move failed is not remembered; the answer says the force must be given again.
- Folders removed outside `removeWorktree` (the locked-initializing sweep, the human stale-leftover and `node_modules` reclaims).

## Do not

- Do not delete a worktree where it stands. Move it, then delete the moved copy.
- Do not let a failed move delete anything, or be left unlisted.
- Do not delete on a later try without `lookBeforeRetry`, and do not read its failure as clean.
- Do not judge a folder git had not called clean by the first try's time, and do not take the mark off without a look through git.
- Do not try to move without a look since the last await or wait (a forced removal excepted).
- Do not count ignored files at the first try.
- Do not say "delete" about a folder Loom gave up on, and do not count its note as told when no session got it.
- Do not let a forced removal of a given-up folder past an open git operation.
- Do not read a `git status` without its branch line as clean: a killed or silently failed git "succeeds" with no output.
- Do not keep a folder for a detached HEAD that a branch or a tag holds, and do not count a remote-tracking ref as holding it.
- Do not derive a give-up from an entry's age or tries.
- Do not delete a landed branch while its listed folder is still there.
- Do not count a kept folder as an attempt, or park it.
- Do not put anything but a moved worktree under `.loom-removing`, and do not let the trash pass take another name shape or follow a link.
- Do not name the trash or a moved copy like a `.stale-<ts>` set-aside: those are never deleted.
- Do not suggest deleting in the note about a kept folder, and do not store it as told when no session got it.
- Do not put a file name or git's words from such a folder into a prompt raw, or name more than 10 files.
- Do not key the note on the words of a failed look, or send more than one per folder in 24 h.
- Do not hand a landed card's folder to the reuse.
- Do not answer a confirm from the verdict cache while the worker's folder is listed, and do not speak of force in that answer.
- Do not force a removal without first naming what it takes, or call a folder it takes "kept".
- Do not tell anybody that Loom removes a parked folder by itself.
- Do not clear the entry of a landed branch that could not be read.
- Do not read a `git worktree list` without the main checkout as "nothing is checked out".
- Do not drop a landed folder's entry while the folder is there, for a git operation or anything else that only keeps it.
