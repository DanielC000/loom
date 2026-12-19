# Round 28 predictions (card 0676103d)

Written before the mutant legs ran; corrections are appended below, never edited in place.

- m6494 (the already-merged check without `taskAlreadyTerminal`, after a restart): KILLED by the restart scenario. With the directory planted after the boot the fresh op no longer takes the early branch, runs the gate again and does not report `ALREADY_MERGED`. Confidence medium: the scenario's own first probe showed `emptyKind: ALREADY_MERGED`, which only the early branch returns.
- m6495 (GitWriter.commit without the canonical lock): KILLED. The REST commit then runs at once, steals the squash the merge staged, and answers before the release.
- m6496 (GitWriter.createBranch without the lock): KILLED. The branch is created at once, mid-merge, and the merge's commit lands on it, not on the mainline branch.
- m6497 (batch fast-forward without `checkIndexLock`): KILLED, but the failure shape is uncertain: git itself may refuse the fast-forward on the present `index.lock`, which would give a refusal that is not typed `indexLockPresent`.
- m6498 (createWorktree without the lock): KILLED if the two cuts really overlap in the hook; SURVIVAL is possible when the daemon serializes the two spawns before the git sequence (not read).
- m6499 (batch pin follows the live checkout): KILLED by the pre-dispatch divert scenario only; the during-the-gate scenario should stay green on it.
- m6500 (worktrees folder inside the home): KILLED by the sibling-folder scenario.
- m6501 control: green.

## Corrections after the runs (appended)
All seven mutants were KILLED on both platforms, the control green. The two uncertain predictions: m6497 was killed as predicted in shape, the batch is refused WITHOUT the typed `indexLockPresent` flag (git's own failure), and the scenario's check on that flag fails (got `[false,null,1,[]]`); m6498 was killed (the hook lines interleaved), so the daemon does not serialize two spawns before the git sequence. m6499 was killed by the pre-dispatch divert scenario; whether the during-the-gate scenario stays green on it was not isolated (the confirmation runs the killing scenario alone). m6494 was killed, but NOT as predicted in mechanism (correction, fix round): the mutated daemon does not run the gate again; the fresh op is refused before the gate ("worktree stamp unreadable" on Windows, the dirty-tree check on Linux), and `ALREADY_MERGED` is also returned at service.ts:22522 and :24589. m6495 (correction): the writer was refused and nothing was stolen under the mutant; it is killed by the answered-before-release check alone, so the prediction "steals the squash" was wrong. Fix-round predictions (before the runs): m6502 and m6503 killed by the new assertions; m6505 (m6499's edit against P2 alone) survives; the control is green.
