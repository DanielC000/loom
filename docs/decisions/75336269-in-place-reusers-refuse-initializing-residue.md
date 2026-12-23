# 75336269 — in-place reusers of a worker's worktree dir refuse a `locked initializing` residue

Follow-up to `009976a4` (read `docs/decisions/009976a4-locked-initializing-worktree-reclaim.md` first). That card made
`createWorktree`'s dir-exists REUSE branch heal a killed `git worktree add`'s residue (admin record locked
`initializing`, dir partially checked out). It named one open asymmetry: the paths that bring a worker back IN PLACE,
with no `createWorktree` entry, checked only that the dir exists, so a killed add's residue satisfied them and the
worker (or a merge's union-merge and gate) ran in a half checkout: files missing from the tree show as phantom deletions,
and the admin dir still holds the killed add's `index.lock`.

## The in-place reusers (and what each checked before)

| Reuser | Where | Check before |
|---|---|---|
| `resume()` — the ONE sync choke point shared by boot (`resumeFleetOnBoot`), crash recovery, wake, rate-limit, REST, companion revive | `sessions/service.ts` | `sessionCwdMissing` = `!fs.existsSync(cwd)` |
| `resumeWorkerForManager` (`worker_resume` + `worker_unpark`) | `sessions/service.ts` | `fs.existsSync(worker.worktreePath)` |
| `recycleWorker` | `sessions/service.ts` | `fs.existsSync(old.worktreePath)` |
| `worker_merge_confirm` (solo), before the union-merge and the gate run in the dir | `sessions/service.ts` | `fs.existsSync(worktreePath)` |
| `forkSession` — spawns a NEW row in `src.cwd` (REST `POST /api/sessions/:id/fork`); the fork keeps role `worker` but has NO `worktreePath` | `sessions/service.ts` | `sessionCwdMissing(src.cwd)` |
| `resumeInPlaceRefusal` — the dry run of the in-place resume (80c113f7), so a refusal never stops a LIVE worker first | `sessions/service.ts` | resume()'s other structural refusals only |

Not reusers (no change): the live `worker_report` precheck (the worker is already running there), the GC/Pass B readers
(they only read and reclaim). `merge_batch` runs only in its own `batch-<opId>` worktree, cut by `createWorktree`
(`sessions/service.ts`: `batchTaskId = "batch-" + opId`, then `batchWorktreePath = wt.worktreePath`; `git/batch-merge.ts`
cherry-picks onto `batchWorktreePath` and reads each worker branch by ref), never inside a worker's own dir: out of scope.

## Decision: REFUSE, never set aside; ONE sync git-free reader

- **Refuse.** The set-aside belongs to `createWorktree`'s own cut (rename-first, neutralised `.git` link, lossless).
  Moving a dir out from under a worker about to run in it, or under a merge about to gate on it, would also fight the
  per-task claim (`641cc62c`) and the in-flight-removal guard (`69b631b8`). The remedy in the message is to re-dispatch
  with `worker_spawn`, which goes through that cut.
- **One reader, sync, no git, no canonical lock:** `checkWorktreeReusable(worktreePath, repoPath)` in `git/worktrees.ts`.
  `resume()` is synchronous (it returns a `Session`), so a `git worktree list` cannot live in it; the admin record's
  `locked` file is two small bounded fs reads. Every reuser calls this same function (B-everywhere), so there is one
  place to be right.
- **Typed kinds, never message regexes:** `worktree-initializing-residue` and `worktree-lock-state-unreadable`
  (TRANSIENT). `resume()`, `recycleWorker` and `forkSession` throw `WorktreeReuseRefusal` (`.kind`, `.transient`);
  `resumeWorkerForManager` returns `{refused, reason: kind}`; merge-confirm returns `worktreeReuseRefused: kind`, classified
  `"worktree-reuse-refused"` in `NEVER_CACHED_OUTCOMES`. Boot and crash recovery report the kind as a STATIC, PATH-FREE
  reason (`worktreeReuseResumeReason`, allowlisted in `RESUME_KNOWN_SAFE_REASONS`), never the path-bearing message. The
  `worker_unpark` timed wake DEFERS on the transient kind (like a transient task claim) and drops on the permanent one.
- **The check starts from the admin records, not the dir (fix round):** the dir's own `.git` link is never read.
  The reader scans `<common>/.git/worktrees/*/gitdir` (bounded: `WORKTREE_ADMIN_SCAN_MAX_ENTRIES`, small per-file cap,
  `readBoundedRegularFileSync`) for the entries whose own `gitdir` names THIS dir's `.git`, then reads each such entry's
  `locked`. So a repointed, oversized, garbage, directory or MISSING link cannot hide a residue (a first version read the
  link and was dodged by pointing it at a healthy sibling's admin dir); a dir no admin entry names (a bare dir) is fine.
  Over the entry cap the read is the transient `unreadable` kind, never silently "fine". There is no `worktree-link-invalid` kind.
- **The common dir comes from `defaultTrustedMainRoot(repoPath)`**, not `repoPath/.git`: a project bound to a SUBDIR of its
  repo (a supported layout) has no `.git` of its own and the first version failed OPEN there. That helper resolves the
  toplevel through the durable commondir-trust pin (production pins at bind time); an UNPINNED subdir-bound path still
  resolves to itself and reads as fine, the same fail-soft `defaultTrustedMainRoot` has everywhere.
- **The limit: these records are NOT a trust boundary.** The shared `.git` is worker-writable, so a worker can delete
  `locked`, or pad an entry's `gitdir` past the 4096-byte cap, and the dir reads fine. That is no new power (it can write
  the dir and the repo anyway); the check catches a killed add, not a hostile worker.
- **A relative `gitdir`** (git's `worktree.useRelativePaths`) is resolved against its admin entry dir through
  `parseGitdirPointerValue` (`git/bounded.ts`, the one grammar for a `gitdir` value), never against the process cwd.
- **One bad admin entry does not refuse the fleet (card 59157be4):** an entry whose `gitdir` cannot be read is skipped and
  the scan goes on; it refuses only when NO entry named this dir (the unreadable one may be its own). A matched entry's
  own unreadable `locked` still refuses. So a dir with a second, unreadable admin entry beside a matching healthy one
  reads fine.
- **Who hears about a refusal:** REST resume, fork and restore map `WorktreeReuseRefusal` by type to 409. A timed park
  wake that defers on an unreadable lock tells the manager once per episode (`worker_park_wake_deferred`,
  phase `worktree_unreadable`); the episode ends when the worker is resumed.
- **Unreadable is transient:** an fs error (not "absent") on a matched `locked` file, or on a `gitdir` when nothing matched,
  is retried ONCE (the whole scan), then refused as `worktree-lock-state-unreadable` (wording mirrors 009976a4's "This is transient: retry"). It never marks
  a session's resumability dead (unlike the cwd-missing branch) and every call re-reads, so a healthy resume is never
  refused forever.
- **One resolve-plus-check helper** (`SessionService.worktreeReuseRefusalFor`) serves resume, worker_resume/unpark, recycle,
  fork and the in-place dry run; it is permissive ONLY for `UnknownRepoKeyError` (an unregistered repo key).
- **Fork:** the guard sits BEFORE the fork row is minted, and `resume()`'s guard keys on `worktreePath ?? cwd` for role
  `worker`, because a fork row keeps role `worker` with no `worktreePath` but runs in the source's worktree.

## Empirical basis — a REAL killed add on this git (2.47.0.windows.2), recorded 2026-12-22

A real `git worktree add -b k1 <wt>` stalled mid-checkout by a smudge filter on one file (the filter announces itself,
then hangs), killed by its captured PID with `taskkill /F /T`. Kill ORDER matters (measured: 1 run in 4 with a plain `/T`, 3 in 6
in the test before it was fixed): if the hung filter dies before git does, git finishes the checkout (a non-`required`
filter) or rolls itself back, and there is no residue at all. The test therefore snapshots the descendants of the captured
pid and hard-kills them top-down (every git process before the filter); on POSIX it kills the process group (unverified on
Linux). The disk state below is from the ordering that does leave a killed add:

```
.git link:  "gitdir: C:/…/r/.git/worktrees/wt\n"
admin dir:  ["HEAD","commondir","gitdir","index.lock","locked","logs","refs"]
locked:     "initializing\n"
worktree:   [".git",".gitattributes","a.txt","b.txt"]        (slow.txt and z.txt never written)
worktree list --porcelain:   … locked initializing
```

So the `locked` file holds git's own `initializing` (with a trailing newline), the `.git` link names the admin dir, and
the admin `index.lock` is left behind. `worktree-reuse-real-killed-add.mjs` re-runs this on every run and asserts both
readers agree.

## Deviations from the brief, and known limits

- A dir that NO admin entry names (a bare dir, which every resume-family fixture uses as a "worktree") is fine and reused
  exactly as before; a first version refused a missing `.git` link and broke `worker-park-and-resume.mjs` (at least 20 FAIL
  lines). The admin-record scan keeps that behaviour while refusing a REAL registered residue whose link was removed.
- A repo whose `<common>/.git` is not a directory (an unusual layout), or an unpinned subdir-bound path, is not checkable
  git-free and is not refused.
- The merge-confirm check runs on the not-already-landed path (right before the union-merge); an already-landed
  finish does not gate on the dir.
- The `worker_resume`/`worker_unpark` tool descriptions name the two typed reasons; no card id appears in them.

## Tests (each RED against the check removed, GREEN with it)

`worktree-reuse-refuses-initializing-residue.mjs` — R1 (`worker_resume` + `worker_unpark`), R2 (`resume()`), R3 (boot
`resumeFleetOnBoot` counts it `failed`, its healthy sibling resumes), R4 (`recycleWorker`, refused before `recycle_begin`),
U (the reader: human lock, no lock, oversized lock, a repointed/garbage/oversized/directory/MISSING link all still read residue,
a bare dir and a forged link are fine, the entry cap, one retry then transient, unreadable lock through every reuser and
self-healing), S (a subdir-bound project), F (fork refused before a row is minted; a fork's later resume refused), W (the
unpark wake defers on the transient kind), M (boot/crash reasons are static and path-free), I (the in-place dry run), X
(agrees with 009976a4's `listLockedInitializing` on the simulated killed checkout).
`worktree-reuse-refuses-initializing-residue-merge-confirm.mjs` — merge-confirm (residue, never cached, transient then
lands, a repointed or missing link still refuses). `worktree-reuse-merge-confirm-controls.mjs` — the healthy and human-locked
controls. `worktree-reuse-real-killed-add.mjs` — the real kill above and the same agreement.
`descendant-pids-creation-filter.mjs` — the kill helper's creation-time rule on a synthetic process table (no process is killed).

## Do not

- Do not set a dir aside, unlock, or delete from an in-place reuser: refuse. The lossless set-aside is `createWorktree`'s.
- Do not take the canonical lock or run git for this check: it must stay sync and git-free so `resume()` can call it.
- Do not read the lock state from `git worktree list` in `resume()`/`recycleWorker`/merge-confirm, and do not keep a second
  reader of the same fact: if `listLockedInitializing` and `checkWorktreeReusable` disagree, fix the reader, not the test.
- Do not read the dir's own `.git` link to find its admin entry (worker-writable: repointing it at a healthy sibling hides
  the residue). Start from `<common>/.git/worktrees/*/gitdir` and match entries that name this dir.
- Do not derive the common dir as `path.join(repoPath, ".git")`: a subdir-bound project has none. Use `defaultTrustedMainRoot`.
- Do not key a resume guard on `worktreePath` alone: a fork of a worker has none. Use `worktreePath ?? cwd`.
- Do not widen a test's process kill by a bare ParentProcessId walk on a live-fleet host: a reused pid makes an unrelated
  orphan look like a descendant. Use `descendantPids` (creation-time filter, `test/_descendant-pids.mjs`).
- Do not mark a session's resumability dead, or cache a merge verdict, for a transient (`worktree-lock-state-unreadable`) refusal.
- Do not classify a refusal by message text: use the typed `kind`.
- Do not return `unreadable` from the scan at the first bad `gitdir`: one unrelated entry would refuse every worktree.
- Do not call the admin records trusted: the shared `.git` is worker-writable.
- Do not widen a test's fallback kill past the captured pid.
- Do not widen "refuse" to a `.git` that is absent without first fixing the fixtures that use bare dirs as worktrees.
