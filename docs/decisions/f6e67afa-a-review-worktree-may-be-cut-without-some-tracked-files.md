# f6e67afa — a review worktree may be cut without some tracked files, all or nothing, and the reviewer is told

Tracked evidence costs gigabytes per worktree.

## The setting

`reviewWorktreeExclude`: `orchestration.` for the primary repo, its own field on a registry entry (never inherited), empty by default. Each pattern starts with `/` and a literal top-level name (`reviewWorktreeExcludeProblem`), so none can take the whole tree. A person sets it in Settings or the repo editor; the elevated Lead may set the project key; the agent config shape rejects it, because a pattern can hide a file from the reviewer of the agent's own work.

## The cut (`git/review-sparse.ts`)

Used only for a review's FRESH cut: `worktree add --no-checkout --lock --reason initializing`, `sparse-checkout set --no-cone '/*' '!<pattern>'…`, `checkout`, put every file the reviewed branch adds or changes back on disk, check that status is clean, `unlock`.

- A failed step: the new folder goes, the full tree is cut, the spawn result says why. A git child maybe alive: the spawn fails, nothing is removed.
- A folder that cannot be removed fails the spawn with both reasons: retried while git lists it, else moved into the worktree trash (`5e7ad920`).
- A reviewed commit that changes nothing against the checkout's HEAD: the full tree is cut.
- A daemon dead before `unlock` leaves a `locked initializing` record: every reuse sets it aside, the boot sweep reaps it (`009976a4`).
- No evidence folder is guessed from a naming habit: what the branch changes stays on disk.

## Who sees the sparse folder afterwards

A marker file in the worktree's git folder tells Loom's cut from the person's own sparse checkout.

- A recycle or reuse kickoff says what the folder lacks, or that it "may lack files".
- Before an implementing worker reuses the folder, before `run_gate` and before `worker_merge_confirm` merges or gates in it, the full tree is put back (`sparse-checkout disable`, then nothing may be missing), only for a folder Loom marked; if that fails, the spawn or the check is refused. `merge_batch` gates a fresh tree of its own.
- Measured (git 2.47, win32): a `disable` ended half way leaves `index.lock` and a cut-off file that reads ` M`, still after a second `disable`. So the marker notes the files before git writes them, and a later run names those that read as changed. Only the exact text of a fresh cut means "no earlier restore". A list too large to read back is not written and nothing is restored.
- The steps by hand are printed only for a folder whose own entry names it AND after git answered there: another entry's index would fill this folder.
- With a worker's `sparse.expectFilesOutsideOfPatterns=true` a file written at a left-out path keeps its skip mark; the restore keeps it, and it reads as changed.

## What is read of a sparse folder (`git/worktree-admin.ts`)

All worker-writable, read on the daemon's thread.

- `<worktree>/.git`: bounded, regular file only (`d7b1c969`), parsed by `parseGitdirPointerValue` (`9300bb11`), accepted only as a direct child of this repository's `<common>/worktrees`. `checkCommondirTrust` is not used: it refuses more, and names no git folder.
- `<git folder>/gitdir`: bounded, compared as text, never resolved; a relative one is relative to the git folder. Loom's own side is compared as spelled and with its PARENT resolved.
- No other folder's file is read; one right beside this folder is `lstat`ed, to tell a gone folder from a standing one.
- The marker: presence by `lstat`, first line bounded. `info/sparse-checkout`: only under a real `info` folder, bounded. Its text reaches a kickoff shortened and made harmless.
- `config.worktree` (`git/toplevel.ts`): bounded, regular file only, never followed; git gets the bytes on stdin with `--no-includes`. `config` itself git opens, through a link too, as before: a link to an unreachable share or a FIFO there holds a git child to its time limit.

## The judgement

**One judgement reads the disk once.** `takePicture` reads each fact one time; verdict, second folder, way out, earlier write and every text are pure functions of that picture (`git/review-verdict.ts`, which imports nothing that reads). Two things are read after it: the restore reads the marker again, for the list of files, and the notice reads the pattern file. A restore that writes and then fails takes a new picture. An ordinary folder (`.git` leads to its own unmarked entry, no marked or unlookable entry names it or may) pays for no other entry's back-pointer and opens no marker; its kickoff reads five times more than before (its own back-pointer), accepted.

| The folder | Restore | Kickoff |
|---|---|---|
| `.git` leads to a marked entry that names the folder, and no other entry does | puts the tree back | what is left out, and an unfinished restore |
| anything could not be told that matters, or a marked entry claims the folder otherwise | refused | may be missing |
| a marked entry cannot say which folder it names, and `.git` leads to no entry naming the folder (a `.git` DIRECTORY lets this one through) | refused | may be missing |
| anything else | untouched | silent; with a sparse-checkout file, what git lists off disk, or "may be missing" |

**Three answers.** Every field is yes, no or could not tell; a missing file or a well-read meaningless value is "no", any other failed read "could not tell". `test/review-sparse-model.mjs` goes through every picture, fails one field at a time and holds: the verdict is the same or refused with "try again", no way out appears that was not there, and a "begun" that was told stays told. Its exceptions are listed there with their reasons. `test/review-sparse-failed-read.mjs` does the same with real folders for what lies before the picture.

**The one read that hits several entries is the folder's parent** `realpath`. A back-pointer that ends in another name is "no" before the parent is asked for: asked first, a parent that never resolves made every other worktree "uncompared" and would have refused ordinary folders for good. So "uncompared" means a folder of the SAME name under another spelling of the parent, maybe this one: a marked entry refuses, no restore runs beside any, no recipe.

A failed read becomes "could not tell" where it fills a field; `resolveGitDirsSync` answers null, so git is asked, whatever the folder's `.git` is. The main checkout's `realpath` only admits a UNC pointer: where it failed and the pointer is refused for being UNC (a mapped drive: git writes the share's name, Loom spells the letter), that is "could not tell". Two places swallow and are left: `defaultTrustedMainRoot` falls back to the bound path, which resolves to the same repository or to nothing, and `sparsePatterns` gives no patterns, which changes no verdict.

**The picture takes some milliseconds**, and a spawn beside it cuts and prunes entries. An entry `.git` names that the listing did not have or that is gone, a `.git` or a marker that vanishes between two reads: could not tell. A claim moving between entries shows as two claimants or none (the way out then names one `HEAD` fewer). Not closed: a `.git` or back-pointer read while somebody rewrites it in place reads as it stood (empty, so "no"); Loom never rewrites either.

## What a person is told

- **The worker's kickoff** gets a short text of its own: an earlier restore did not finish (files may be CUT OFF); git did not answer (ask for another try: only a time limit, a git that could not start or one that said nothing); or mixed up or not tellable.
- **A manager** gets the whole reason as `folderWarning` (`worker_spawn`, `worker_recycle`; also the log), with a passed-on refusal's own remedy (`git/bounded.ts`), which may name a change to git's files. The sentence about a planted `commondir` pointer only where one was found; a refusal that says something could not be read asks for another try and never says "do not retry". `folderWarning` says "look again with the next recycle". `run_gate` gives the worker the reason without any step. The "pending" notice offers no replay; `worker_merge_confirm` says "nothing was changed" of the canonical repository only.
- **ONE folder** (its `.git` is gone, a directory or leads to no entry of this repository, and everything was told): stop its worker, rename the folder aside, start the work again. **A SECOND folder** (the entry `.git` leads to names another folder; another entry names this one; a marked or unlookable entry cannot say whose it is or could not be compared; or the identity record refuses, `65d35189`): NO recipe, change nothing until a person has looked, because a new worktree makes git drop entries. Each better recipe opened a new way to lose something.
- NO silent entry is taken for this folder's own, whatever its name: that exception failed three times. Cost: one marked entry that stays unreadable takes the recipe away from every refusal in that repository. It does not stop a folder whose own entry names it from being restored.
- Entries WITHOUT a marker do not count; a failed read of one takes the recipe away all the same.
- "Loom changed nothing" stands only where every marker that counts was read. "Had begun" after a write (said a little too often: the marker is written before git is called), "may have begun" where only the marker of an entry that may be this folder's says so, or a marker SEEN there cannot be read. A marker never seen claims nothing in the manager's and the restore's text; the kickoff still warns "may", for that worker is about to use the files.
- A moved worktrees root counts as the SECOND case (the other folder does not stand right beside this one). A repository bound to a subfolder: git refuses in the worktree, so a marked folder is refused, not restored.
- `bounded.ts` words six failed `realpath`s and two about `core.worktree` as facts, so they read "do not retry": they err to asking a person.
- A failed listing: the refusal claims no cut-off files (nothing is known, ordinary folders are refused too); the worker's kickoff says "may", for it is about to use the files.
- No lock to delete stands beside "change nothing"; an identity refusal or one of Loom's own gets no step; lists name five entries, no text is cut at its end.
- The way out loses, and says, the old git folder (staged content, a detached HEAD, a half-done merge); files stay.
- Not `git worktree repair`: record `65d35189` refuses its new `.git` (new file id), and it can move another entry's back-pointer. Not `prune` by hand: it removes entries it cannot read.

## What this does not solve

- An identity refusal's shared text (`git/bounded.ts`) still prints the old recipe where the restore does not answer first; a card of its own.
- `folderWarning` is in the answers of `worker_spawn` and `worker_recycle` only; a queued spawn drained later and a `worker_revive` leave the reason in the log.
- With no marker left in the repository (the entry dropped), nothing of the folder is read and a restore answers ok though files are missing.
- Another folder's entry can read as this folder's own: it takes a wrong back-pointer and a second damage. The way out then names the other's `HEAD`, and following it lets a spawn drop that entry.
- A second entry that names this folder, whose back-pointer read FAILS, is left out of the judgement; refusing would let one lastingly unreadable stranger stop every folder of the repository. It lets through (a) a restore through the marked entry `.git` leads to, which names the folder too: it writes there and removes that marker, and the second entry's warning is not told; (b) where the folder's own entry is unmarked and the second one is marked (or its marker cannot be looked at): the restore says ok, and a warning of that second entry is not told.
- Let through with a marker still there, two damages each: a marked entry naming another folder while the folder's `.git` is gone, a directory or leads elsewhere; a `.git` DIRECTORY beside a marked entry that cannot say which folder it names.
- A linked `<common>/worktrees` reads as "no marker"; a folder moved behind a link before (`65d35189`) passes `run_gate` sparse.
- A worktree `.git`'s parent check uses `realpath`, which follows a link to a share (`9300bb11`).
- A worker that adds a second claiming entry AND makes the marked entry unlookable and unreadable gets an ordinary answer; it could as well remove the marker.
- A folder whose LAST part was replaced by a link is compared as spelled. A locked own entry makes the spawn fail after the way out.
- A silent own entry has a way on no text prints: writing its back-pointer again (run once, without an identity record).
- The prune of ANY spawn drops one of two entries that name one folder; older than this, filed on its own.
- A parent that never resolves: "try again" every time beside a second entry for a same-named folder, and for a marked folder spelled through a junction (its entry holds the real path).
- After a restore that was ended, the refusal of a landed card's folder (`5b0ffa29`) lists a cut-off file as somebody's work, and it never says that a kept folder lacks files. `worker_merge_confirm` of such a folder refuses it as dirty; where a marker says, or may say, that a restore began, it says not to commit (`cutOffAdvice`), and it cannot tell a cut-off file from a later change. Where git's folder cannot be named at all, it keeps the ordinary text.
- By reading, not built: `worker_merge_confirm` of a branch found already landed restores nothing (no gate is expected); if its second look finds no landing and the folder is clean, the gate may run in a sparse folder. Nothing lands from it: such a squash refuses.

The sweep never reclaims a review spawned ON a card (`37fe091c`).

## Measured (git 2.47, win32)

- A half-made cut shows all files deleted; `add -A` stages that.
- `git add` of a new file under an excluded path exits 1; `git rm` of an excluded file refuses; squash, `add -u`, `commit -a` stage no deletion. A merge of an excluded conflicted file can leave it unwritten on disk.
- The first cut leaves `extensions.worktreeConfig` on in the person's config, so git reads `config.worktree` for the main checkout too (`toplevel.ts` reads both), and moves `core.worktree` and a true `core.bare` there; `extensions.*` there are ignored.
- git reports a config file it cannot open as "not set", so `settingSteps` checks that.
- 48,000 files, 40,000 excluded: sparse cut 6.6 s, full 27.3 s.

## Rejected

- Cone mode: a new top-level folder merged later is missing.
- A pattern file plus `-c core.sparseCheckout=true`, no config written: later merges write the excluded files again.
- Sparse for implementation workers (they add evidence and merge main): separate card.
- A post-checkout hook: it writes it all first.

## Do not

- Do not use cone mode, or the variant without per-worktree config.
- Do not reuse a half-made cut, and do not unlock before the status check has passed.
- Do not cut anything but a review's fresh worktree sparse.
- Do not let an implementing worker, a gate or a landing use a folder Loom cut sparse: put the full tree back first, or refuse.
- Do not cut sparse without telling the reviewer, in its own kickoff, what is not on disk and how to read it.
- Do not accept a pattern that is not anchored under one literal top-level name.
- Do not let an agent's config write set the key.
- Do not judge a repo from `config` alone.
- Do not print a step that deletes, repairs or prunes git's own files, or one by hand for an entry that does not name the folder. The ONE exception: a stale `index.lock` of the folder's own entry, after a restore that was ended.
- Do not read a worktree's `.git` or pattern file bare, or look at what `.git` names before it is checked against this repository.
- Do not give implementation workers this cut without solving the conflicted-file and `git add` behaviour above.
