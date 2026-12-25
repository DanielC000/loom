# 4c31cc0a — a re-cut saves what it discards before it resets

The re-cut of a reused, 0-ahead branch still discards tracked edits (13cc2300). Before the reset, Loom now writes them to `<project work dir>/recut-copies/<card>/<time>-<random>/`: `files/` (the bytes on disk), `index/` and `stage1..3/` (staged blobs that differ from disk) and `manifest.json`. No verified copy, no reset.

## Why files, and not `git stash create` or a ref

Run on git 2.47 (Windows), in throwaway repositories. `stash create` fails on a `git add -N` entry and on unmerged entries (which exist with no `MERGE_HEAD`), fails under `index.lock`, rewrites the index, stores what the clean filter leaves (a filtered line was gone), does not restore mixed line ends byte for byte under `core.autocrlf`, and captures neither an assume-unchanged nor a skip-worktree edit. A ref under `refs/loom/` is not sent by `push`, `--all`, `--tags` or `--follow-tags`, but `push --mirror` sends it, `clone --mirror` takes it, `log --all` shows it, and it puts secrets into the shared object database.

## Proof, and the window that stays

The copy is read back and compared with the disk as it is then, after the status and the index listing are read again. Making a copy can take up to the time bound, so after it everything that has to hold for the reset is asked again (the branch tip and ahead count, HEAD, an open operation, hidden marks and what is in the way), and last the status, the index listing and each copied path's stat. Any difference means no reset.

What stays is the time between the last check and the reset's own writes (the note's one flushed write, and the write's duration): a file saved, an untracked or ignored file created where main adds one, a folder put at a tracked path, or an edit behind a new assume-unchanged mark can still be lost. Run (git 2.47, 2.34): `read-tree --reset -u` does not refuse; it overwrites all of these, as `reset --hard` does; `read-tree -m -u` refuses an untracked file but still overwrites an ignored one and keeps the edits that are to be discarded. Moving the files out instead of copying them was rejected, because a failed reset would leave the worktree stripped.

How long that is, measured from the start of the last checks to the end of `read-tree` (win32, git 2.47, one host, three runs each, N files both edited in the worktree and changed by main): N=1: 817 to 868 ms; N=200: 1.10 to 1.18 s; N=2500: 3.34 to 3.55 s, of which `read-tree` itself is 1.9 to 2.0 s. The 2500 runs raised the 2000-files-per-copy limit. Another card's gate was loading the host for part of the time, and other hosts are not measured.

## The reset is two writes, and their order

The hard reset is `read-tree --reset -u <main>` (index and files), then `update-ref <branch> <main> <checked tip>` (the branch), which git refuses if the tip has moved. When it refuses, `read-tree --reset -u HEAD` puts index and files back to the branch's own commit: the discarded edits are then only in the copy, and the text says so. If that fails too, the text says to commit nothing. A commit made at any point stays on the branch.

The other order (branch first) was built and rejected: a stop between the two writes left main's changes staged in reverse, the next start recognised nothing, and over a limit the remedy, followed literally, committed the revert of main (run). In this order a stop between leaves main's changes staged the right way round, and the next start copies and re-cuts.

## The note of an interrupted re-cut

Three stops leave a state that must not be committed (run). Inside `read-tree`: index old, some files main's, some missing, `index.lock` left; a commit records the missing ones as deletions. Between the two writes: main staged over the old tip; committed, and main later reverting it, the landing brings it back. A commit made just before `read-tree` and no repair: committing undoes that commit.

So before `read-tree`, `loom-recut-in-progress.json` (worktree, branch, from, to, the copy's folder, time) is written into the worktree's private git dir, flushed and read back; without it there is no reset. A note that already stood is never replaced (a new re-cut adds its target to it) and never removed by a start that fails; over a lock, or one that cannot be read, no re-cut is tried. It is removed by the re-cut's own success, or where the tree reads as clean AND HEAD is the note's old tip or one of its targets: a half state can be committed, and then reads clean. The repair of a refused `update-ref` counts as success when it ran without an error, HEAD read the same before and after it and the tree then reads clean. A note that cannot be deleted after a success is rewritten as finished, which counts as no note; only if that fails too does it stand, and the start names it. The rewrite opens the file without creating one, empties it and writes; a stop between the two leaves a note that reads as unreadable, never as none (and, like any unreadable note, goes over a clean tree). Opening with numeric `O_TRUNC` fails with `EINVAL` on win32 (Node 22.16), which made the rewrite a silent no-op there. The rewrite is run on Windows only; POSIX is not run. The random temporary name has no test. A `git stash` of a half state reads clean at the old tip, so the note goes and `stash pop` brings the state back unmarked (not closed). A failed `read-tree` is not repaired by a second write: HEAD, index and the size and times of every path it writes are compared with what they were before it. Equal (a held lock): the note goes and the error says nothing was discarded. Different or unreadable: it stays. A file git's status does not report, one behind a hidden mark or an untracked one, does not keep the note either. One that cannot be read counts as present; one naming another worktree or branch is named to the manager and not followed. A worker can write that git dir, so the note is written under a new name opened only if nothing is there, and never onto a folder or a link: then there is no reset, and the start says so.

While it stands the start gives only its own texts: the worker is told to commit nothing and report blocked, nothing is merged, and the manager gets a way out that saves and compares everything before `git reset --hard HEAD`. Under the limits the next start recovers without that, by copying and re-cutting. The codex auto-commit and every `done` report refuse too, as does `merge_batch` (a committed tip may hold the half state), and a recycled worker's prompt carries the worker's text. `worker_merge_confirm` refuses as well, and asks before every route that lands, finalizes or removes a worktree that is still there: with no gate there is no union-merge to ask, and a finish for an already-landed branch removes the note with the worktree. `forceRemoveWorktree` does not pass it, and the finalize after a thrown confirm is skipped over a note. Not covered: boot reconcile and the worktree sweeps do not look for a note. That main later reverting a change is not undone rests on this: nobody is told to commit it. The note says only that a re-cut was interrupted; it is evidence of nothing about the content.

The way out first asks whether the index holds, at any path, what is neither the old commit's nor main's: index equal to main's alone is Loom's own write, but a version somebody staged and then edited further would be in no file after the reset, so any output stops the reset, and both versions are written out as files. Without a readable note, anything staged stops it. The way out names the ignored files a reset would overwrite, for the reader to move out; it saves no other ignored file, no hidden-marked edit and no NTFS stream. It compares names with their case folded on every system (Windows lost `C.TXT` to a tracked `c.txt`, run), so it can name one too many. Letters outside ASCII are folded under `C.UTF-8` (run: GNU awk 5.0 in Git Bash folds `É`); where that locale is missing only ASCII is folded, and an `É`/`é` pair is missed. A line break in a name is shown as `<newline>`. Other awks and systems: not run.

Known limit: an unreadable note over a stop between the two writes ends in "leave the note": the staged check then compares with `HEAD` alone and names main's own changes. It has no way out yet.

Accepted limits of the look before a confirm: a corrupt note over a clean tree is removed by the rule above, so a half state committed under it lands; and a worktree folder whose `.git` link is gone reads as having no note.

## What is not copied, or not twice

A staged blob that HEAD's tree names is not copied: the re-cut's branch has no commit of its own, so main holds it. The manifest has its id. The others are read by one `cat-file --batch`, whose answer is checked blob by blob; the checks on a wrong id and on a truncated body have no test, as no real git was found that gives either, and stay. When a complete copy holds the same entries and bytes (read back, not taken from its manifest), no new one is made and that one is named: a worktree can be "modified" again after every reset (raw content under a clean filter), and would otherwise use up the card's copies. Every copy is compared, not only the newest: two tracked names that differ only in case leave the other one "modified" at each reset.

Only the content of a file is copied. An NTFS alternate data stream on it is lost with the reset (run), as are its ACLs and timestamps.

## Names

Every path is split on `/`, and on Windows a part holding `\` or `:` is refused before anything is written: a hand-made index entry with backslashes wrote a file outside the work dir (run). Only folder names of Loom's own form are counted or listed, because they go into prompts.

A copy is complete when it holds `manifest.json` and no `INCOMPLETE`. Every reuse or re-attach names the folder that holds the card's copies, because a spawn that fails after its reset, or a restart, has told nobody where they are. No text calls one copy the newest: an equal older one is named again instead of a new one, so the last discarded edits may be in any of them.

## Bounds

100 MB and 2000 files per copy, 20 copies per card; over a limit the reset is not run and the text names a way out (commit the edits on the branch: a branch with a commit of its own is never reset). The way out is two commits, the staged state first: `git add -u` alone would replace a staged version with the file on disk. Nothing deletes a complete copy; removing old ones is separate work.

The work dir can be written by workers, so a copy is not proof against tampering. Every folder below the projects root must be a real one: a junction planted there would put secrets wherever it points.

## A folder where a tracked file was

When git reports the file deleted and a folder stands at its path, the copy records a deletion and copies nothing from the folder. `reset --hard` removes the folder with everything in it (run, git 2.47). What the folder may hold is decided before the copy, by the re-cut's in-the-way check: an untracked file there blocks the reset; a git-ignored file below a place Loom re-writes (`.claude/skills/`) does not, and is deleted uncopied (run: `worktree-recut-unheld.mjs`, "ignored only"). That is the behaviour from before this card. A tracked or staged file inside the folder has its own path in the list and is copied.

## Named limit: content git calls unchanged

What `git status` does not report is not copied, and a reset can still destroy it. Run: with a clean filter that drops lines holding `LOCAL`, a file with such a line showed no status, and `git reset --hard` to the same commit erased the line. Covering it would mean comparing every tracked file with its blob and copying each mismatch: every LFS or git-crypt file (the latter as plaintext secrets), which could block every re-cut of such a repository.

## Do not

- Do not reset when the copy was not written, not read back equal, or over a limit; never write a partial copy and go on.
- Do not put anything slow between the second round of checks and the reset.
- Do not move the branch before index and files are written, and do not go back to `reset --hard <main>`.
- Do not tell a worker to start the card again, or that nothing was discarded once `read-tree` has run.
- Do not write into the worktree without the note on disk, or remove a note over a worktree not read as clean.
- While a note stands, do not offer a worker any command that writes, or commit or merge for it; do not offer anyone a discard because of it.
- Do not write below a copy except through the one function that checks the name.
- Do not read a path that cannot be looked at as "deleted": only an absence git itself reports as a deletion is one.
- Do not open anything but an ordinary file, or follow a link, in the worktree or on the way to the copy.
- Do not put file content into a log, event, card or answer: only the folder's path.
- Do not delete a complete copy from the re-cut, and do not name or count an incomplete one.
