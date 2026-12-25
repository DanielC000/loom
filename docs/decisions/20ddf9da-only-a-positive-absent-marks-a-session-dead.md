# 20ddf9da — only a positive "absent" marks a session dead or deletes anything of its own

`~/.claude/projects` can be unreadable for a moment (EACCES, EMFILE under load, a drive away, a redirected folder, a project dir that is a link with its target away). Every look read that as "no transcript". One boot then stamped every stored session `dead`, failed the whole fleet's resume, and nothing brought it back once the folder returned. The stamp also stripped parked and pause-held protection, so cleanups removed a parked worker's worktree (with its git-ignored files) and scratch folders.

## Decisions

- A look answers `present`, `absent`, `empty` or `unreadable` (`TranscriptLook`, `sessions/transcript.ts`). Only `absent` marks or deletes. `absent` needs a complete listing without the id AND one of: the listing holds a transcript that a stored session row names (no threshold), or (claude) the session's own project folder is a real folder, not a link, created before the session's last measured turn (`ctxUpdatedAt`; where the file system gives a creation time). Only a look that read the transcript moves that stamp; an exit moves `lastActivity`, which would let a folder remade by hand pass as the session's own. A session never measured has no such proof and waits. Managers and plain sessions share the repository's folder, so the folder alone proves nothing. With neither, the answer is `empty`.
- A folder that goes away between being named and being read is "could not read" for the judge; the scratch cleanup still counts it as holding nothing.
- A missing worktree or cwd is answered before any transcript doubt: `resume()` marks that row as it did before this card.
- In the codex archive's place only a really missing entry means "nothing there"; a plain file or a link with its target away could not be read.
- `empty` on an install where no session ever completed a turn is a final answer ("start a new session"), so a first session is not told to try again for ever. Otherwise it is waited on like `unreadable`.
- One listing answers every session of one pass. The sweep takes it off the event loop.
- A boot that gets no answer lists the session (`sessions/deferred-resume.ts`, stored in `app_meta`) instead of failing it. It is tried every 60 s for up to an hour per process and again at every boot, through `resume()` and its gates. A listed session keeps its worktree, its task and its queued input.
- A transcript that is SEEN always wins: the session's own file at its computed place (claude), or its id among what a listing still saw beside a failure (both harnesses). Only then may a failure answer. So one folder that never reads again keeps down only a session that was looked for and not found. A listing that met a failure reports `error` plus `partial`; `partial` proves presence only.
- While a worker waits, its card is claimed against every other worker, for `resume()` as much as for a spawn. Of two that both wait (possible only from a state older than this rule), the newest of the card comes back and the older one's wait ends (card 717ac173, `docs/decisions/717ac173-*.md`); when which is newer cannot be told, neither starts.
- A claim refusal keeps the entry. A wait ends without a resume on a stop, a kill-all, a finished card, a successor or a refusal that will not clear; input the entry carried is then handed to the successor or the manager in words, or kept in full in a `fleet_resume_entry_failed` event when there is neither (a cut could be the only copy); the alert and the console line say where it lies, never the text. A parked worker's wake is deferred while the claim lasts.
- Only a refusal that cannot change ends a wait in the retry: the transcript proven gone, or no usable engine id. A stop, a kill-all, a finished card and a successor end it before that. Anything else keeps the entry.
- An entry goes only once its input is stored or delivered. A damaged stored list is said and kept beside its readable part.
- A waiting worker keeps its seat against every other spawn and resume, and the retry never goes over the cap or starts a worker whose manager is not up. The live manager of the same agent is told which workers wait.
- An older manager of the same agent is not resumed past one that waits.
- When the retries of a run are used up, the owner and the managers are told that Loom has stopped trying.
- A waiting worker is treated like a parked or pause-held one where the manager's workers are picked out: it moves with a recycle and an adoption, counts as the manager's load, keeps its `node_modules`, is listed with `resumeWaiting`, and a message to it is queued for its resume. It is the manager's to resume or stop only while it is its parent, so another manager is told to ask the owner to stop the old one and hand its workers over, never to resume or stop what it cannot.
- Every way a wait ends offers the seat to the queued spawns.
- A worktree that is certainly gone (the folder above can be listed and it is not there) ends the wait for good only after five passes in a row (the held worker's wake count) and four retry intervals of real time. Any pass that sees it or could not look starts the count again; "could not look" (a drive away) keeps the wait. Neither pass reaches `resume()`, which would mark the row dead for the missing folder. The retry timer does not stop while a count runs.
- The crash watcher spends no attempt on an older manager that a waiting one holds back, nor on any session that is itself listed as waiting: the retry owns it.
- `resume()` refuses a listed session whose folder is not there with a "not yet" (`WaitingFolderError`): nothing is marked, a due wake is deferred and kept, a boot keeps it listed. The retry looks at the folder for every role. A "not yet" never sends the "your wake is gone" notice.
- For a park or a pause hold, carried input leaves the entry as it is stored; a hold is recorded once.
- A worker's wait that ends for good names the carried input and what was sent during the wait, each with its sender, in one notice to the current manager (a sender that is a session is told too) and closes those rows: a later resume does not deliver them. The list's removal, the durable notice and the closing are one transaction.
- A stop ENDS the wait also when that hand-over fails: the carried input goes into the event, and the retry never resumes what was stopped. Where not even that can be written, the entry stays with its input and this process's retry leaves it alone.
- A manager's rows (worker reports, owner and peer messages) are never closed when its wait ends: they stay open, so the next manager of its agent is given them as for any stopped manager.
- The retry timer is set in one place. A session getting an owner that lives (an adoption, a recycle, a resume of the manager) starts it again with a fresh count, when that manager or an earlier one of its agent has something waiting. Never before the boot's own start call, after a shutdown or inside a restart; "stopped trying" is said once per set of waiting sessions and of those who hear of them, so a new owner is told.
- Carried input is older than anything sent during the wait: it is handed over before the durable rows are redriven, and a row holding the same input is closed. A usage-limit park keeps `resumeAfterRateLimit`'s own order.
- Input handed over while the list could not be written is skipped as many times as it was handed over, by count and not by text alone: two equal inputs are two inputs. The count is dropped once the shortened list is written.
- A redirect of a waiting session replaces the carried input too. It may be the owner's and has no other copy, so its full text goes into a `deferred_input_superseded` event first. A first prompt that never landed is not replaced: it goes in the redirect's own turn, below it, and its record stays open. Its bare text is kept in the entry apart from the framed turn, so a later redirect frames the task again and lists the earlier redirect as discarded.
- A daemon_restart holds the retries from the moment it takes the set the next boot brings back, and lets go if it refuses after that. A failed build never holds them.
- Parked and pause-held protection rest on the park or hold itself (so a wrongly stamped parked worker keeps its worktree; `worker_stop` ends it), also when the transcript is positively gone. Ending the park or hold releases it.
- Where a "false" reclaims or consolidates a lineage (`isDurablyResumable`, the recycle settle), no answer reads as resumable.

## Cost measured

`sweepDeadSessions` over 1,300 project folders and 2,000 rows (1,990 gone), one loaded win32 host, 2026-12-24: before this card 133,620 ms in one block; with the first landing 2,243 ms, longest block 587 ms; with "a seen transcript wins" (a direct look per unlisted row) 1,184 / 1,609 / 1,600 ms, longest block 731 / 770 / 860 ms. Accepted.

## Known limits

- A claude root recreated so that it already holds this project's folder reads `absent` through that folder (card bb4606df).
- A claude root moved away and recreated, into which a Loom session has already written, still reads `absent` for older sessions. A creation-time sign is a later card.
- `HOME`, `USERPROFILE` and `CODEX_HOME` in a project's `sessionEnv` still make the engine write elsewhere (later card).
- A missing working directory still marks `dead` (later card).
- Rows already wrongly `dead` are not lifted at boot; a resume by hand that succeeds lifts one.
- A lone stored session whose transcript was deleted is never marked: there is no witness.
- "Stopped, but still listed" and "handed over, but still listed" are remembered in memory only: where the list cannot be written AND the daemon restarts, a stopped manager can come back, or input can arrive twice.
- A stop whose hand-over fails puts only the carried input into the event: the stopped worker's queued rows stay open.
- Once a waiting entry is gone (a parked or pause-held worker after a first redirect), a second redirect discards the framed turn that holds the never-landed first task, as for any parked worker (card 1ed6bb2c).
- A superseded manager's rows are left to the recycle carry, not closed by the ending wait.

## Do not

- Do not mark a session dead, delete anything of it or strand its lineage on `empty` or `unreadable`.
- Do not let a listing failure become an empty set, and never read an absence out of a partial one.
- Do not let a listing failure answer for a session before its own file was looked for.
- Do not let another worker of a card resume or spawn while one waits.
- Do not drop an entry's carried input without delivering it or putting it in words where someone reads it.
- Do not list the folders once per session in a pass over many.
- Do not key park or pause protection on `resumability`.
- Do not put an await between a deferred session's checks and its `resume()`.
- Do not drop a deferred entry because a look failed.

Tests: `packages/daemon/test/transcript-unreadable-keeps-sessions.mjs`, `packages/daemon/test/transcript-unreadable-bad-folder-and-card.mjs`, `packages/daemon/test/transcript-unreadable-waiting-follows.mjs`.
