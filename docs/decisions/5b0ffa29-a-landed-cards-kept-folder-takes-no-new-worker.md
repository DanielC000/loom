# 5b0ffa29 — a landed card's kept folder takes no new worker

A card lands, but its folder is kept because something in it is not on main. A later `worker_spawn` on the card got the same folder and the landed branch. The new worker's `git add -A` and landing then put a person's untracked or staged file on main. `worker_recycle` of the landed worker, and `worker_revive` onto another landed card, reached the same folder.

## The rule

`worker_spawn` (also from the cap queue and `worker_revive`) and `worker_recycle` are refused, before anything is written and before a predecessor is touched, when all three hold:

1. the card's folder for that repository is there;
2. the card's newest run landed: its newest `merge_done` comes after its newest `session_spawned` of an origin that starts a new run;
3. the branch is not held (`isBranchHeld`): a held branch still owes main its late commits.

One function decides this for both doors (`SessionService.refuseLandedFolder`). The only way on it names for a card is a follow-up card, which gets a folder and branch of its own.

A worker WITHOUT a card is recycled into its folder too. It is asked by its lineage: a `merge_done` (not `reconciled`) of the session or of a `recycledFrom` ancestor, or the listed landing. The way on named there is a new `worker_spawn`.

## The one read of session rows

A run whose start was never recorded still counts: it started before `session_spawned` existed (every upgrade has such runs), or the write failed, which `recordSessionSpawned` swallows. Without this a healthy, unlanded run of a reopened card is refused. It counts when a worker row of the card and repository was created after the landing, was not recycled from another, and filed no `session_spawned` of origin `recycle`. A resume of any kind (manager, boot, a person's `rest`) is filed for a run that already exists, and an upgrade's boot resume files one for every live worker, so it does not keep a row out. The worker that filed the `merge_done` is the run that landed and is left out whatever its row's time says, so a clock that steps back during a run does not make it look new. A deleted row leaves the refusal standing.

Older installs: the newest release before this rule (v0.34.0) writes `merge_done` but no `session_spawned`, so the session row decides there; a `merge_done` without `repoKey` counts for every repository, which errs toward refusing.

## Why events

`orchestration_events` are never pruned, and `merge_done` and `session_spawned` survive the deletion of a session or an agent. Session rows do not, so the newest run is not read from `sessions`, with one exception below. The rule needs no git and no landing ledger, so it cannot fail to be read. A recorded landed tip was considered and left out: it would also refuse the recycle of a worker that is at work in a folder that was reused before this rule, and it costs git reads that can fail. Equality of the branch tip with a recorded tip is wrong anyway: a late commit, or one reuse that merged main into the branch, moves the tip.

## Which events count

- `merge_done` without `reconciled: true`. A reconciled one is written at boot from the board alone (card in the terminal column with a `merge_request`), with no check that anything landed, or attributes an older generation's landing that a newer run has already superseded.
- `session_spawned` with `role: "worker"` and an origin that `STARTS_NEW_CARD_RUN` marks true. Only `agent-tool` does (spawn, cap queue, a replayed failed spawn, revive). `resume`, `boot-resume` and `recycle` continue a run; `rest` is also what a person's REST resume of a worker files. An origin the table does not know counts as no new run, so it errs toward refusing, and a new one does not compile until it is classed.
- A spawn that fails after its event still counts. The event is written only after the check has passed, and the failed run leaves a fresh folder that the next spawn must be able to take.
- `card_worktree_cut` counts as a new run. It is filed BEFORE every fresh cut of a card's folder (no cut if the write fails) and survives an agent's deletion, so a spawn stopped after its cut (a pause, a usage limit, a changed agent, a dead daemon, a re-queued cap entry) does not leave a fresh folder refused as landed. `session_spawned` and the row read below then matter for runs from before this record.
- These events are scoped to the repository (`repoKey`, `null` = primary). An event without the key counts for every repository.

## A hold git cannot confirm

`isBranchHeld` answers a failed git read with a hold, which keeps a branch from being deleted. Here "held" lets a worker in, so an unconfirmed or unreadable hold refuses all three doors with "could not tell whether ..., try again" (`holdState`). A tip that was not read is unconfirmed too (`tipUnread`), a missing branch included: the hold might have ended by an equal tip, and a git that dies without output reads as a missing ref. No healthy case is lost: in a folder whose branch is really gone HEAD is unborn, and a new worker's commit would be a root commit holding the whole tree and whatever a person left there. Some causes never pass (a landed tip that is gone, a retaining commit that left main), so the text also names the way on if it keeps saying so.

## What the text says

It names what a look into the folder finds (`lookBeforeRetry`, compared with the landing's time): new or changed files, an open git operation, a HEAD that nothing holds, and the commits since the recorded landed tip. It says that the files may be a person's or the landed worker's and that Loom leaves them. A look that fails says that Loom could not look. It never offers deletion, force or moving files out.

## The other refusal about a landed folder

On the SPAWN path, a folder listed as wedged with `landed` keeps its own refusal ([`5e7ad920`](5e7ad920-a-worktree-is-moved-aside-before-it-is-deleted.md)): this rule is not asked about such a folder, so one call never gets two texts. A tasked review keeps the review's refusal.

`worker_recycle` never reaches that refusal, so it asks this rule about a listed folder too. There the entry's `landed` counts as the record of the landing even with no `merge_done` (a finalize that failed or crashed before the event).

`worker_resume` answers `merged` for a worker with a `merge_done` as before, and also when its folder is listed with `landed`: a resume by the manager lifts the merge's retirement, so without this it went into the folder. A held branch stays resumable, because the worker itself is its fix path; an entry can carry `landed` from an earlier landing while the branch is held. `worker_revive` is not named there: it requires a `merge_done`.

## Not covered

- A folder that a spawn reused before this rule: that spawn is the newest run, so the card is not refused.
- A landing whose `merge_done` was never written: a crash between the squash and the event (boot reconcile writes it later only for a session it does not protect, and never when it cannot find the landing); a retained branch that released itself by tip equality until a confirm finishes it; a merge by hand; a finalize that failed before the append.
- A recycle made before this rule after a landing: that successor is at work, filed no new run, and is refused at its next recycle.
- A card moved between repositories: rows written before this rule carry no `repoKey`, so such a newer spawn counts for every repository and allows.
- A folder that is gone: unchanged, the branch is re-attached or cut as before.
- A clean folder of a reopened card stays refused while it is there.
- A person's REST resume or fork of the landed worker still opens it in that folder.
- An automatic resume at boot of a worker that was never retired, after a boot finalize that listed its folder and died before the event.
- A branch that landed nothing of its own has no `merge_done`: its folder is reused as before.
- A person moves a landed folder away, a spawn writes its cut event and fails before the cut, and the person moves the folder back: the next spawn reuses it.
- The leftover of a killed `git worktree add`, or of a spawn stopped after its cut, from before this record is refused.
- After a recycle the landing names the successor, so a clock that steps back far enough can still make the first worker's row look newer than the landing.

## Do not

- Do not read the newest run from session rows, which can be deleted, except for a run whose start was never recorded.
- Do not skip the question for a worker without a card.
- Do not count a resume, boot resume or recycle as a new run.
- Do not count a `reconciled` `merge_done` as a landing.
- Do not check after the set-aside, the recut, the forward or the predecessor's stop.
- Do not say that nothing is new when the look failed.
- Do not name a way on that deletes, forces or moves what is in the folder.
