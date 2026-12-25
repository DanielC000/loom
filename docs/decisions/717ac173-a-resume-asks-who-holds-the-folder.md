# 717ac173 — a resume asks who holds the worker's folder, and a refusal loses nothing

A worker A that died by itself could be brought back (crash watcher, its own wake, `worker_resume`, the owner's resume) into the folder and branch of the worker B spawned on its card in the meantime, as long as B was not running. A then saw B's uncommitted files as its own, and B's unpark was refused and its wake dropped.

## The rule

`resume()` asks `sessions/resume-hold.ts` before it starts a worker. The crash watcher, the in-place resume and `worker_resume` ask the same function before they act. The same check also asks what the worker's card says: see 4f72d214.

- Another worker of the same folder or card that is alive, parked, held since a pause or waiting for a deferred resume refuses every resume, the owner's included, and is named with a way out its reader can take.
- A refusal the reader did not ask for is told to the manager once for each holder and each time the refused worker has run. It is not told at all when the holder is newer than the refused worker, whether it runs, starts, is parked, is held since a pause or waits for its transcript: that is the ordinary respawn. The record of a notice counts once it was delivered, or while its copy is still queued for the manager there is now.
- A newer worker of the card or the folder that took it over, also one that has exited, refuses every automatic route for good. The owner and the manager may still resume the older one by hand, and are told why that matters. "Newer" goes by when each last took the card: its spawn, or a later resume by hand that started. So an older worker brought back by hand is the card's latest, and its own wakes work, unless its card is finished, gone or moved, which they are asked about (4f72d214).
- A newer worker took over unless the contrary is proven. Proven: it got no folder; or it has no ended turn, no report, no confirmed turn and nothing typed besides its first prompt, and also (i) it never reached ready and nothing was typed, or (ii) its first prompt was never typed, or (iii) that prompt is recorded as lost and nothing else is queued for it. A loss counts for (iii), when the prompt had been typed, only if a transcript was found and read without a turn. A missing first-prompt record and a prompt typed but not confirmed count as taken over. A lost prompt whose only trace is a queued message refuses for now, not for good.
- A worker that was running when the daemon stopped comes back: a restart restores what was so, and only a holder keeps it back.
- Of two workers that both wait, the newest of the card comes back. The older one's wait ends and its input goes to the manager; if the newer then fails for good too, the manager is told that neither is back. When which is newer cannot be told, neither starts.
- Sessions of one fork family (one root along the fork and recycle links, with a fork among them) never hold a folder or card against each other: forking is the owner's deliberate act, and refusing would strand a worker whose fork is alive. Keeping a fork's work apart is card 9b380f75.
- A refusal that can pass keeps a wake. A dropped wake hands its note to the manager, and so does a refused webhook or event trigger with its payload. Without a manager all of these are kept in an event on the session, which the owner is alerted to.
- A folder that cannot be read, a link whose target is away included, is neither there nor gone: the resume is refused and nothing is marked. A folder that is gone is left to `resume()`, which closes the row, unless a spawn or a removal may be cutting it again.

## Not covered

- A worktree somebody re-cut by hand, with no newer worker row, is not detected.
- `worker_spawn` retires no earlier worker: the check is made at the resume.
- Folders are compared by resolved path, and through links when the last part of the other path is the last part of the own folder or of its target: a short (8.3) name or a link spelled differently from both is not seen.
- A fork made AFTER a newer worker took the folder over is newer than it and can start there by itself. The cure is card 9b380f75.
- A resume by hand counts once the launch returned; an engine that exits seconds later still took the card.
- A claim by hand that cannot be written counts from memory and is written again when a turn of the worker ends, at the latest when it exits. A daemon stop before that loses it, and the newer worker is the card's latest again.
- A session row older than the first readiness ever recorded cannot prove it was never ready, so it counts as taken over. If storing readiness fails, a typed prompt still shows that the worker was up.
- Something a person types into a worker's terminal that no hook ever confirms is not seen.
- A held notice can arrive twice: after a stop between its storing and its record, or when a queued copy moves to a successor.
- Losses judged before the transcript read was recorded count as taken over.

## Do not

- Do not count only a live other worker: a parked, held or waiting one owns the folder too.
- Do not read a failed look as "nobody holds it" or as "the folder is gone".
- Do not exempt the owner, or `allowSuperseded`, from a holder.
- Do not let a worker taken over by a newer one come back by a wake, the watcher, a webhook, a trigger or a companion.
- Do not read a missing first-prompt record, or a prompt typed and not confirmed, as "did nothing".
- Do not fold case in SQL to find a holder: SQLite folds ASCII only.
- Do not stop a worker for an in-place resume before this has been asked.
- Do not drop a wake, carried input or a payload on a refusal without putting it in somebody's hands.

Tests: `packages/daemon/test/resume-holds.mjs`, `packages/daemon/test/resume-holds-families.mjs`.
