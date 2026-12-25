# 208caeb3 — a landed lookup that could not be read refuses; git output that grows with a repository is not collected

## The lookup

"Is this branch already on main?" answered `null` both for "no" and for "could not look". A confirm that could not look went on as for "no": it merged main into the worker's branch and squashed without expecting a landing, so content a person had reverted on main could be landed again (with no `gateCommand`, straight away). A branch with nothing to land got `ORPHANED WORK`, with advice about a commit on main.

Now there are two exports and no third:

- `lookUpLandedSquash` answers `landed`, `not-landed` or `unread`. Every caller that goes on to land, merge or refuse uses it. `unread` refuses (`landing_unread`, never cached, a plain re-confirm looks again); a batch drops only that candidate.
- `findProvenLandedSquash` answers a sha or `null` for "no proof". Only callers that keep or leave things on `null` use it: the diff view, a merge notice's suppression (a notice is never suppressed on "unknown"), the already-landed finalizes and boot-reconcile.

The walk itself keeps the name `findLandedSquashCommit`, module-private.

## Two faults in the content check

Refusing on "unread" made a check that failed every time into a card that could never be confirmed, so both were fixed with it. The check passed the branch's changed names back to git as pathspecs, read without `-z`:

- a non-ASCII name came out quoted, matched nothing, and content that had NOT landed read as landed (measured: one file `é.txt`, main holding other content);
- about 900 names did not fit a Windows command line, so the look failed every time (measured).

Both listings are now read NUL-separated, with renames off, and compared in the daemon.

## A git that says nothing

simple-git calls a run failed only if the exit is not 0 AND stderr has text. A git that was killed or died at start-up prints nothing, so a lookup read it as empty output: "not landed" from `log` and `merge-base`, "landed" from a listing or `branch --list` (reproduced: a reverted file landed again). Every read behind the landed lookup, the map lookup's included, goes through `landedLookupGit`, a `canonicalGit` with `strictExit`: any exit other than 0, or none, rejects. The one answer read from such an exit is `merge-base` exit 1 with no output, "no common ancestor", and only when a second ask ends the same way. "Is this a commit?" is asked with `rev-list --ignore-missing`, which answers a missing id with exit 0, so it needs no second exception.

Not closed: a `merge-base` ended by `taskkill /F` also exits 1 and prints nothing, and two such ends in a row are read as "no common ancestor". Other callers of simple-git still take a silent death for empty output (their own card).

## Limits of the lookup

- With the branch gone, four reads give none of git's words (the recorded base, the path set, the ledger's ref, the ledger's `merge-base`): `verifyPersistedPathSet` and `classifyAgainstLedger` swallow the error, so the refusal says only that a candidate could not be checked.
- More than 8 candidates whose content fails is answered "not landed", not "unread": "unread" at that cap would lock a branch that has landed nine times for good.
- A rename whose old name is still on main now reads as not landed (renames are compared as delete and add). Before, only the new name was compared.
- The second listing grows with what differs between the landing commit and the branch tip (measured here: at most 355 KB, 0.2 s, 4,300 commits back).

## A lookup that fails every time

It can happen: a history where `git log --grep` passes its 15 s or the output limit, a repository with a missing object, a pre-ledger boundary commit that no longer resolves (branch gone). The refusal then repeats. There is no override on purpose: the text says what git said and to ask the owner, who repairs the repository or lands the card by hand.

After a landing by hand the confirm still refuses, so it is not how the card ends: the owner or the manager moves the card to its terminal column and stops the worker (`worker_stop`); the branch and worktree stay until somebody who has checked main removes them.

## Large and split output

- `repoTreeHasJsTsSourceFile` appended a whole `ls-tree -r` to one string inside a stream listener; past 512 MB the append throws there and ends the daemon (measured: 1,229 bytes of git objects, 1 s). It reads name by name, keeps only the end of the last one, and stops at the first hit. A cut or failed listing with no hit is "not applicable", which its caller takes as "referenced": the full gate.
- `collectGitOutput` decodes each stream across chunk edges.

Other listeners that append without a limit, where no realistic way to 512 MB was seen (card for the remaining limits): `hosts/remote-run.ts`, `mcp/decisions.ts`, `pty/host.ts` (process and load queries), `pty/win32-root-creation.ts`, `companion/stt.ts`, `sessions/session-files-gc.ts`.

## Do not

- Do not read `unread` as `not-landed` in anything that lands, merges, or words a verdict on the branch, and do not cache that refusal.
- Do not use `findProvenLandedSquash` where `null` leads to a write or a refusal, and do not export the underlying walk again.
- Do not suppress a notice, finalize or delete anything on "unknown".
- Do not pass a listing of names back to git as pathspecs, and do not read a name listing without `-z`.
- Do not collect output that grows with the repository into one string inside a stream listener, and do not take a listing that was cut or failed for "nothing matched".
- Do not append a `Buffer` to a string (`+=`) in a stream listener: a character cut at a chunk edge is garbled.
