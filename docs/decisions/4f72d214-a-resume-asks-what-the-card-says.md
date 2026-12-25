# 4f72d214 — a resume asks what the worker's card says

A worker could be brought back by the crash watcher, its own wake, an event trigger, a webhook or a companion although its card had been finished, deleted, moved or put on hold. The check of 717ac173 (who holds the folder) did not look at the card.

## The rule

`findResumeHold` (`sessions/resume-hold.ts`) asks `cardState` after the holder and the newer worker:

| who asks | what holds it back |
|---|---|
| the owner | nothing; told what the card says |
| what was running at a stop (boot, restart intent, the retry, in-place) | nothing |
| the manager (`worker_resume`, `worker_unpark`) | a hold; told of the rest |
| a waiting worker reached by a wake or a trigger | a finished card |
| every other route | held, finished, gone, moved to another project or repository |

A hold can pass, so it keeps a wake. The others are final: the wake is dropped and its note goes to the manager. A card that cannot be read refuses for now and is never "gone". A worker without a card (a reviewer, a fork) is not asked about one.

A finished card still ends a wait: the retry does that before it calls `resume()`, and now says so once when there was no input to hand over.

A worker resumed by hand onto a finished, gone or moved card stays an automatic start's "no": its own wake is refused and dropped. The warning of that resume says so, and says that a held card's wakes are kept.

The cap is asked after this check where a wake is due (the park branch of `resumeForWakeSync`): a full cap is not announced for a worker that may not start. The crash watcher, and only it, refuses a worker it already gave up on (`session_recovery_abandoned`, not recovered since) without a held notice: nothing of its own would have started it. A wake, a webhook or a trigger would, so their refusals are told.

When a recycle's successor fails to start and the card is held or unreadable, the `recovery` text sends the manager to neither `worker_recycle` nor `worker_spawn` until that has changed.

## Every door that can start a worker on a card, and its answer to a hold

| door | answer |
|---|---|
| `worker_spawn` | refused |
| the spawn queue at the concurrency cap | refused, through `worker_spawn`'s own look |
| `retryOpId` | refused |
| `worker_revive` | refused, through `worker_spawn` |
| the owner's resume and restore | goes ahead, told |
| `worker_resume` | refused (`card-held`) |
| `worker_unpark` | refused (`card-held`) |
| `worker_recycle` of a worker that is not running | refused; a running worker may be replaced |

`worker_recycle` asks at its entry and again after its last await before `recycle_begin`. A hold set later, while the old session is being torn down, is not seen.

## Not covered

- A card finished by hand while its worker ran comes back after a restart. A lost first prompt of a WAITING worker on a finished card is not told.
- The note of a wake that waited long for a hold arrives without its age. A parked worker on a held card stays parked past the 24 hour bound.
- A card that is reopened or moved back does not get a dropped wake back; the manager has the note.
- A second hold set without a run in between is not told again; the wake is kept.
- A card of a second repository that is moved to another project and back loses its repository key, so its worker reads as moved until the key is set again.
- A worker without a manager whose wait ends on a finished card, with no input, is told to nobody.
- The retry counts as what was running, although hours may lie between: a hold set during the wait does not stop that worker.
- A poll job whose target is on a finished, deleted or moved card keeps retrying at its backoff. Nothing is lost.
- One refused park wake can give three notices (held notice, dropped wake, dropped park wake).
- A fork has no card, so a hold does not reach a fork of the held card's worker.
- The crash boot leaves the worker of a deleted card down without a word. The only delete is refused while a session of the card is live.
- The exemption of what was running at a stop is shown by passing rows only: no injected fault that switches a restart exemption off was run.

## Do not

- Do not hold back the owner, or what was running at a stop, because of the card.
- Do not read a failed look at the card as "gone".
- Do not drop a wake for a hold: it can pass.
- Do not answer a manager's hold check from one "current state" value: a card can be held and finished at once.
- Do not let a recycle start a stopped worker on a held card.

Tests: `packages/daemon/test/resume-card-states.mjs`.
