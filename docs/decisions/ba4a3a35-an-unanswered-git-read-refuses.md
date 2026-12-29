# ba4a3a35 — a git read that a landing hangs on must prove it answered

simple-git calls a run failed only if the exit code is not 0 AND stderr has text. A git that is killed, or that Windows ends at start-up (0xC0000142), prints nothing, so the call succeeds with empty output. Decisions read that as "nothing there". Each was run: one dead `rev-list` let the reviewed-tip check accept a commit nobody reviewed; two dead config listings let a planted merge driver run; a dead owed-commit list made `worker_merge_confirm` answer `merged:true` and drop a held branch's late commit.

## Do not

- Do not ask whether one commit reaches another with a command whose "yes" is no output. `rev-list --count --max-count=1 A ^B` prints `0` or `1`; anything else refuses.
- Do not weaken the merge-driver listing check to "not empty". The listing must END with `loom.listingend`, given as the last `-c`: git lists command-line config last, so that proves the listing is whole. Both listings need it.
- Do not read a range with `rev-list` alone in the owed landing. Ask its `--count` first and compare the length of the list; every object id read there must be one.
- Do not report an unanswered read as a verdict about the branch ("advanced after your review", "does not apply cleanly", "carries content of its own") or as a trust refusal. It is `GitUnansweredError`: nothing was decided, and running it again is right.
- Do not give `GitUnansweredError` a base class that lets a caller's catch fall through to "nothing there". It is a `CanonicalGitRefusal` so that fail-closed catches stay closed; `describeGitFailure` leaves its `refusal` flag off.
- Do not let a merge be left out of a replay on silence. `mergeCommitBlocksLinearization` needs the merge's own id first in both the parents line and `diff-tree --cc` (no `--no-commit-id`), and asks "is this parent on main" as a count. It THROWS `GitUnansweredError`: the owed landing and `landing-kept` report it as unread, `merge_batch` drops the candidate with that text.
- Do not let an unanswered read reach a branch that marks a refusal as trust (`trustRefusalResult`, both identity probes, `inMainCheckout`, the second merge preview) or leave it without `transient` on a result that is otherwise cached (the union's probe and its `git merge`, the squash commit).
- Do not read a silent `write-tree` as a staged tree that differs from the preview: that refused the branch and moved files aside.
- Do not read a silent `merge-tree` as a failed preview: a conflict always prints its tree, and the plain error became a cached "rebase" verdict. `mergeTreeVerdict` throws `GitUnansweredError`. Do NOT widen this to every silent exit: a hook may refuse `git commit` or `git merge` without a word, and that would be "run it again" for ever.
- Do not stamp `Loom-Worker-Base` or `Loom-Worker-PathSet` from a read that may not have answered. Do not prove the path list by requiring it to be non-empty: a squash that only moves an `ignore = all` submodule lists nothing (git 2.47, run).

- Do not take an empty `merge.verifySignatures` for `false`, a setting without its closing newline for unset, or an empty branch name for detached: each let an unsigned tip land.
- Do not go on with a `HEAD` read that is no object id: the next call fails loudly about the empty argument, and that plain error is cached as a verdict.
- Do not call a silent `verify-commit`, or an empty `%G?`, "not trusted" or "not signed".
- Do not read the owed landing's `merge-tree` or a `diff-tree --cc` through a lenient handle: an answer cut off after its first line reads as "clean" or "no content of its own".

- Do not take a silent look before a checkout is written for "nothing in the way": the landing's list of changes, the hidden-edit marks and the union's planned changes reject every exit other than 0, and an empty change list between trees that differ is no answer.
- Do not let a gate be skipped or reduced on a lenient read of the diff: a list cut off after the `docs/` files reads as docs-only.
- Do not report "merged" with an empty sha, and do not call a batch's content a match from an empty list.
- Do not take an `ls-files -v` with no record for "no file is left out of this folder" (`listIndex`, `git/review-sparse.ts`): it is no answer, and a sparse folder's marker stays. A tree that tracks no file and carries the marker stays refused for that; accepted.

## A second line that answers for a missing check

In the union, the two reads of `HEAD` (where main stands, where the worktree stands) have a second line behind their own checks: an empty id makes the merge preview's `merge-tree` exit 1 with no tree, which is no answer too. So each row asks for its own question by name; "git gave no answer" alone does not show that the read's check is there.

## What decides what is protected, noted or taken back (confirm and `merge_batch`)

Before the first write to a checkout, no answer refuses the landing. After it, a throw does harm itself: files already moved aside would stay missing and an unconfirmed kill would not be quarantined.

- Do not read the owner's staged list (batch `stagedBefore`, solo entry), the union's status or the list of what a hook staged through a lenient handle: each silence let the owner's staged version, a draft, or a hooked file be destroyed.
- Do not count a union `status` without its `## ` branch line: exit 0 with nothing reads as clean.
- Do not throw out of `takeBackLanding` after its first move: ask once more, finish what can be finished, say what could not be told, and always return `stopped` and the moved files. An unread list never overwrites a real `stopped`.
- Do not accept an empty `--git-common-dir`: it resolves to the checkout, and files are moved into the owner's tree.
- Do not clean up after a failed squash commit whose HEAD cannot be read: the commit may have landed. Not `headMovedUnverified` either: nobody saw HEAD move, and that flag files an alert.
- Do not clean as after a finished squash when the squash reported an error: the owner's files are moved aside.
- Do not make `wtRead`, `wtGit` or `git` strict as a whole: `symbolic-ref -q`, `merge-base --all` and `rev-parse -q --verify` answer with a quiet exit.
- Do not take exit 1 of `merge-tree` with the tree line alone, or any other wordless exit of a strict read, for an answer.

- Do not prove a read on the landing path through `killableCanonicalRaw`: it refuses on a quarantine, so a quarantine raised after the squash spoiled the tree capture and the refusal no longer named the staged residue. Use the strict handle.
- In `mergeTreeVerdict`, every exit other than 0 and 1 without text on stderr is no answer, whatever stands on stdout. Ask that BEFORE the exit code: a git a signal ended has no code, and read second it became a cached "rejected".
- Do not read anything in the checkout for a clean-up, move or reset after a squash whose death is unconfirmed, or under a quarantine: both checks stand above the unmerged probe, whose failure cleans up.
- Do not squash with anything staged, on a path the landing writes or not: the tree would differ and everything be taken back, with the squash blamed.
- Do not ask a failed read again after a timeout or a refusal (`askOnceMore`, `git/bounded.ts`; record 027bad41). `GitUnansweredError` is a refusal by class only and IS asked again.
- Do not put a helper that turns every error into null (`readHeadShaAndBranch`) behind `askOnceMore` without passing its raw error through: the timeout becomes "no answer" and is asked again.
- Do not reject a bounded git read with a plain `Error` on timeout: `askOnceMore` knows a timeout by `WithTimeoutExpiry` alone, so every private timer throws that class. A row for it lets the read hang; a stand-in that throws the class itself proves nothing.

## What the manager is told when main may have moved

`mayHaveLanded` has more readers than the refusal's own text.

- "Landed" has three answers for a batch: landed, not landed, not known. Do not read a missing value as either of the first two: `gate_status`'s weaker-pass text, both `retryWarning` renderers and the post-gate-throw text each handle all three.
- Do not say "nothing was landed" or "landed nothing" where `mayHaveLanded` is set: not in a candidate's fallback reason (also under a quarantine) and not in the batch's settle notice.
- Do not record `batchLanded:false` or "the batch fast-forward did NOT land" for it: both mean unknown.
- Do not tell a candidate that was never in the fast-forward (dropped, stranded, over the cap) that it may be on main.
- Do not advise `worker_merge_confirm` under a quarantine without saying that a person has to clear it first.
- `batch_merge_ff_unverified` is written for every fast-forward that may have moved main: `gate_status` points at it.
- The same event is written where a step threw after the gate and nobody knows whether the batch landed, once per batch op.
- Do not say "not landed" of a candidate whose "still on main?" check (record 9b8e00bd) could not be read: say that this call did not land it. Do not count it with those held because main lacks their work, and tell a held one to wait for a standing quarantine like the others.

## With the review after a landing (record 5a432ac6)

- Do not word an unanswered review check as "no review covers" the new commits, nor as "no new review is needed": neither is known.
- Do not let a review refusal name `worker_merge_confirm` under a quarantine without the wait in front, in `merge_batch`'s fallback too.

## `merge_batch` asked again while the repository is quarantined

Every read in front of the attach can answer differently after the first call (main's "still on main?" door cannot preview under a quarantine, so a batch that was on main was answered "nothing eligible"). So the answer depends on none of them: the service keeps which ops ran over each RESOLVED worker set, with the tips at the mint, and looks there first. A settled op is served only if a raise of it is in the latch that stands now (by raise token) and no candidate's tip has moved (a branch the op landed and that is gone has not; an unreadable tip has); else a running one is joined, the newest first. Anything else is refused whole, saying nothing about main but to look at it first: the memory is gone after a restart, and a subset of a set has another key, so the sentence does not depend on it. A finished card that a quarantine used to let through by way of the batch's solo fallback is refused too. Confirm a card whose work is already on main only AFTER the quarantine is gone, not before: a confirm made under it finalizes nothing, and its answer is cached, so the card stays unfinished afterwards too.

The service asks for the latch twice: at the top, and again directly before the attach with nothing awaited in between (the call holds no claim or reservation there). Nothing lands UNDER a latch, but something can have committed just BEFORE the raise (assembly holds no landing lock) and then been refused its finalize, so its branch and tip stand: a served raiser without `mayHaveLanded` says so.

At a mint the set's older ops are dropped, with their kept values, except those still running or holding a raise. The older raiser has to stay: a second op over one set can be minted while the first still runs (over the cap, the same ids in another order pick other candidates).

- Do not serve a settled verdict only because it is one that is replayed elsewhere: a later landing that was no batch op (a direct confirm, a solo fallback) can have made "red" or "not landed" false. The raiser's verdict speaks only of its own run.
- Do not remember a tip that was read after the one the assembly picks.
- Do not pin a candidate to a tip from this read: it only compares. Assembly picks only a tip a review check read (record 5a432ac6); where none could, the candidate is refused.
- Do not let `merge_batch` reach a door or `pendingOps.attach` while the repository is quarantined.
- Do not let the look mint, or add anything to the registry: it joins or reads.
- Do not compare the latch by its shown id: that is a hash of the repository's key and is the same after a clear and a new raise. Compare raise tokens (`quarantineHeldByOp`).
- Do not key the memory on the chosen candidates: who is held, over the cap or stranded differs from call to call.

The row for a failed commit that did land uses a `gitFactory` stand-in that commits and then throws: git ignores a `post-commit` hook's exit, so no real hook can produce that state.

Known rest: the `diff --cached` reads trust exit 0. A status scan of the owner's whole checkout under the landing lock would cost seconds, and no way is known by which a dead git ends with exit 0.

## When to run the whole listing sweep

`git-unanswered-landing-sweep.mjs` runs by default a named choice of config listings, one for most places that handle a dead one but not all (the held branch's fast-forward has its own row; the batch's cherry-pick, commit, amend and fast-forward are only in the whole sweep), and pins how many listings each path makes. The whole sweep is `LOOM_FULL_LISTING_SWEEP=1 node test/git-unanswered-landing-sweep.mjs` (about half an hour).

- Run it whole whenever a git call on the confirm or `merge_batch` path is added or changed.
- The pinned number turns red on a new or removed driver-capable git call only: nothing else lists the config. A changed handling leaves it as it is.
- **Pure reads** (`rev-parse`, `rev-list`, `merge-base`, `diff`, `diff-tree` and the like) are covered by their own rows (`_unanswered-landing-rows.mjs`, run by the `git-unanswered-landing-*.mjs` entry files) and by review only, not by the number and not by the sweep, which kills listings alone.

## Still open

- Exit 0 with nothing on the reviewed tip's existence check refuses with "could not be resolved", not with "no answer" (no kill produces exit 0).
- The restore of a sparse folder reads `ls-files --deleted` and `--modified`, where an empty answer is the normal one: an exit 0 with nothing there reads as "nothing deleted" or "nothing changed", and the marker goes. The listing's end marker does not carry over: it rides on `git config --list` printing command-line keys last, and `ls-files` prints nothing a caller chooses.
- **Reads outside the ones this record names can still be taken for "nothing there":** making every pure read on the confirm and batch paths reject a silent exit is card `c970dd2d`'s work. Open on the LANDING PATH until then, all on card `c970dd2d`:
  - the work-tree probe before canonical calls (`assertExpectedWorkTree`) still words a dead git as a trust refusal, and in a batch ends the whole of it;
  - verdicts about a branch from silence: the cut-base `merge-base` ("moved to a different lineage"), the solo preview's `HEAD`, the staged list after the squash, and the batch's `HEAD`, tree and stamp reads ("tampered with");
  - a dead author mail lands as `<>`; a dead read in the rule check's set-up falls back to the `merge=union` search; the inert scan's `git grep` reads exit 1 as "no match";
  - every other read of the union and of `merge_batch`;
  - not followed to its last call, so not claimed: the retained-branch check, the card policy, the mainline facts, the finalize, the batch worktree's creation.
- The squash's staged path list is proven by its exit code, not by its content: an exit 0 with nothing there would still stamp the digest of an empty list (no kill produces exit 0).
- `merge_batch`'s own range reads (`git/batch-merge.ts`) are unchanged: a dead commit or no-merges list refuses, and a dead merge list is caught by `landedTreeDivergesFromExpected` (read by the review, not run).
- The batch fast-forward: a listing with no answer there means git never ran, yet the code goes on to read HEAD and run the landing cleanup. Cost: work in the owner's checkout for a call that never started; nothing was written.
- `resolveOwedRange`: a dead tip or base read refuses a held branch without `transient`, so that refusal is cached until a tip moves, with "inspect the branch by hand" as the way on. Cost: a needless hand look; it never answers "nothing owed" from silence.
- An unanswered reviewed-tip check still sets `reviewedTipMoved` on the confirm's result, though the branch was not read as moved.
- A quarantine raised during a solo confirm's gate: the pre-squash since-landing look cannot preview under it and answers "could not check, confirm again"; only the next call says quarantined.
- Every other lenient read in the daemon. The list is in the card's checkpoint notes; strictness at the chokepoint and the catches that turn a failure back into "nothing there" are their own cards.

## Order of the follow-ups

1. Declare the calls for which a silent non-zero exit is an answer, and log every undeclared silent exit.
2. After that has run live for a while, make every other non-zero exit a failure at the chokepoint.
3. Repair the catches that turn that failure back into "nothing there".
4. The Rust port's driver check, which copies the same leniency (its own card).
