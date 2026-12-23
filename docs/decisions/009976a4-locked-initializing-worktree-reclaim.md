# 009976a4 — reclaiming `locked initializing` worktree records left by a timed-out `worktree add`

A `git worktree add` killed mid-checkout leaves its dir (with a `.git` link) and an admin record locked with git's
own reason `initializing`. `worktree prune` skips locked records, so the residue lingers until a later spawn fails
with "missing but locked". The add-failure cleanup (`worktree remove -f -f`, decision `1a858805`) ran on the 15 s
ref-op bound and timed out under load (6 such warnings on one day), with no retry.

## What the design is

- **Budget:** the cleanup is sized like the add (`max(ref-op bound, add bound)`), not like a ref op.
- **Heal on reuse (the load-bearing part):** `createWorktree`'s dir-exists REUSE branch checks only that a `.git`
  link exists, so a killed add's partial dir used to be reused with the record still locked. Inside the canonical
  lock, a reuse of a path whose record is `locked initializing` now (1) renames the dir aside
  (`<path>.stale-<ts>`, never deleted — same shape as `a5d9c458`), (2) renames the aside's `.git` link to
  `.git.stale`, (3) only THEN unlocks and prunes, and fresh-cuts. **Rename FIRST:** unlocking first left the record
  unlocked after a Windows EPERM/EBUSY rename failure (any process with a handle/cwd in the dir), and the next
  spawn silently reused the residue; now a failed rename leaves the lock in place and every spawn is refused until
  the rename can succeed. **Neutralised link:** the aside's `.git` file and the fresh worktree's name the SAME
  admin dir, so git run inside the aside would read/write the LIVE worktree's index/HEAD; renaming the link
  restores `reclaimStaleAsideWorktreeDir`'s "no live registration points at an aside" premise. Renaming aside
  rather than only unlocking: a killed add's checkout is incomplete, and reusing it would present missing files as
  local edits. The set-aside path is surfaced on `WorktreeInfo.setAsideWorktree` and on the `worker_spawn` result.
- **Fail closed:** if the lock state cannot be read (`worktree list` fails/times out, after ONE in-lock retry) the
  spawn is REFUSED with an error that says it is transient and to retry the spawn; a dir whose lock state is unknown
  is never reused. The canonical lock's own refusals (`RepoQuarantinedError`, index-lock-present) pass through as
  themselves, never reworded as a lock-state read failure.
- **ALWAYS set aside, whatever session history the path has:** git refuses `worktree add` into a non-empty dir, so a
  `locked initializing` record proves the dir's content was written by that killed add; a session row only proves an
  earlier incarnation existed. Unlock-and-reuse of such a dir either throws on a leftover admin `index.lock` (0-ahead
  branch: the unlock already erased the marker, so every later spawn throws, a permanent per-task outage) or
  "succeeds" with files missing that then show as deletions a worker could commit (>0-ahead branch). Set-aside loses
  nothing, so no "protect pre-fix residue" special case exists and no session-history seam exists.
  (An earlier round reused the dir when any row referenced the path; that ruling is overturned.)
- **Aside link not neutralised is surfaced:** if renaming the aside's `.git` to `.git.stale` fails,
  `WorktreeInfo.setAsideLinkNotNeutralised` carries the message and the `worker_spawn` result's
  `setAsideWorktreeNote` warns the manager (git run in the aside would act on the live worktree).
- **Fresh-cut pre-unlock:** before its locked `prune`, a fresh cut reads the record's lock reason and unlocks only
  an `initializing` one at its OWN target — never a human's lock. The add-failure cleanup (`remove -f -f`, which
  overrides ANY lock) likewise skips a record locked for a reason other than `initializing`.
- **Deferred retry, off the spawn path:** a failed cleanup schedules an unref'd timer (async git, never blocks the
  event loop or the spawn response). It is cancelled when `createWorktree` re-enters the same path, AND it
  re-checks ownership inside the canonical lock. Cancelling a timer cannot stop a retry already past it, so the
  ownership check is as strong as the boot sweep's, in TWO layers (the retry reaps only if NEITHER fires):
  (1) a per-path ENTRY EPOCH that every `createWorktree` entry bumps. The failing call captures ITS OWN entry epoch
  (the value its bump returned, not a read at schedule time) and hands it to the retry, which carries it across
  reschedules and abandons — never reaps, never reschedules — once it differs. Any later OR overlapping entry owns
  the path, which subsumes the former active-call set and the CLAIMS part of the claims+rows predicate (a spawn's
  claim is taken immediately before its entry).
  (2) the ROWS check, `BoundedGitDeps.ownsWorktreePath` (`SessionService.isWorktreePathOwnedForInitializingSweep`,
  claims + a session row of ANY state), re-read inside the lock. It is NOT subsumed by the epoch: round 4 removed
  it on the claim that "a row exists only after some `createWorktree` entry returned", which holds for rows minted
  AFTER the failing entry but not for a row minted BEFORE it and brought back IN PLACE with no entry —
  `worker_resume`/`worker_recycle`/`worker_merge_confirm` check only `existsSync`, so the killed-add residue
  satisfies them and the worker writes into it inside the retry window. A dir owned by any row is never deleted by
  the retry: it is left in place (the retry's reap is skipped as owned, not failed) and the only trace is one
  `console.warn` naming the path — nothing else reads `skippedOwned`, and the `locked initializing` record stays
  until the next spawn at that path sets it aside. The BOOT sweep,
  which has no epoch, uses claims+rows only. (A resume/recycle/merge-confirm that reuses a dir in place now REFUSES a
  `locked initializing` one through a separate sync reader: `docs/decisions/75336269-in-place-reusers-refuse-initializing-residue.md`.)
- **Which test fails without which layer** (`worktree-locked-initializing-failclosed.mjs` unless noted; each was shown
  RED against the layer removed or reverted): F (unreadable lock state refuses), R (one in-lock list retry), F2
  (transient wording + pass-through) — the fail-closed heal; M1 (always set aside) — a heal that unlocks-and-reuses;
  K (+ `worker-spawn-set-aside-note.mjs` for the note text and the service/router plumbing) — surfacing an
  unneutralised aside link; H2 — cleanup force-removing a human lock; B2 (win32 only) — unlock before rename; C
  (entry bumps), B1 (rescheduled retry), O (entry-captured epoch) — the epoch; P (a pre-existing row resumed in place,
  with a no-predicate control) — the rows check.
- **`worktree add` is pinned `LC_ALL=C`/`LANGUAGE=C`**: the `initializing` reason is written at ADD time under the
  ambient locale, so pinning only the later `list` reads would not help.
- **Latency (accepted):** the reuse path now takes the canonical lock, so a reuse can wait behind another task's
  add. Owner ruling: correctness over latency.
- **Sweep (boot, after reconcile settles):** `SessionService.sweepLockedInitializingWorktreesOnce` reaps entries
  that are under `WORKTREES_DIR`, locked with git's `initializing` reason, and owned by nothing. Ownership is
  derived PER CANDIDATE, live, inside the sweep's canonical lock: an overlap with `claimedWorktreePaths` (an
  in-flight spawn's claim, which exists before its session row, decision `a5d9c458`) or with ANY session row's
  worktree path. Never a snapshot taken before the lock.
- **Why "any row, any state":** a path some worker row ever referenced is not swept; its residue is healed by the
  reuse branch on that task's next spawn. So the sweep reclaims only never-run tasks and taskless/review keys.
  That is deliberate and conservative.
- **Localization:** `initializing` is git's own string; a localized git never matches, which fails SAFE (nothing is
  healed or reaped). The `worktree list` reads are pinned `LC_ALL=C`/`LANGUAGE=C` anyway.
- **Notice:** the `[loom:spawn-failed]` nudge names `reviewOfTaskId` for a review spawn.

## Do not

- Do not treat a `.git` link as proof a dir is a sound worktree: a killed add leaves one too. Heal a
  `locked initializing` record before reusing its dir.
- Do not delete the dir when healing — set it aside; it may hold uncommitted work.
- Test coverage limit: the rename-first ordering (a held dir refuses the rename and leaves the lock) is proven on
  win32 ONLY (a child's cwd blocks a dir rename there; on ubuntu the leg prints SKIP). No POSIX analogue is added: a
  read-only parent dir needs a non-root user and could not be run on the owner's host, so it would ship unverified.
- Do not unlock before the rename succeeds, and do not reuse a dir whose lock state could not be read.
- Do not unlock-and-reuse a `locked initializing` dir because a session row once referenced it: set it aside.
- Do not reword the canonical lock's own refusals as a lock-state read failure, and do not refuse a healthy reuse on
  one slow `worktree list` (one in-lock retry).
- Do not leave the aside's `.git` link in place: it names the live worktree's admin dir.
- Do not let the deferred retry reap on lock state alone: cancel it on re-entry AND re-check ownership in the
  lock (the failing call's entry epoch AND a row of any state at the path), carrying the epoch across reschedules.
- Do not drop the rows check because the epoch "covers" it: it does not cover a row minted before the failing entry.
- Do not let the add-failure cleanup `remove -f -f` a record locked for a reason other than `initializing`.
- Do not snapshot ownership before taking the canonical lock, and do not ignore `claimedWorktreePaths`.
- Do not unlock a record whose reason is not `initializing`, and do not keep a second path normaliser — use
  `normForCompare`.
- Do not start the boot sweep from inside `reconcileOrchestrationOnBoot`: its git children outlive tests that call
  reconcile directly and break their temp-dir teardown. It is armed from `index.ts` after reconcile settles.
