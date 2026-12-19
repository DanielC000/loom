# 730b9710: a companion upgrade whose resume() throws keeps the messages it drained

## Narrative

`upgradeCompanionCapabilitiesInner` drains the old pty's queue with `flushPending` before the stop, stops the pty, then calls `resume()`. The carried non-durable messages (inbound channel turns have no `onDeliver`) are requeued only AFTER a successful `resume()`. When `resume()` refused before spawning (engine transcript missing, cwd gone, a claim refusal), the catch cleared the park and rethrew before that requeue, so the drained messages were dropped. Durable entries survive (re-driven from the DB on the next resume); non-durable ones had no other home.

`recycleCompanionInner`'s catch requeues only when a pty is alive, which is also never true after a pre-spawn refusal (`enqueueStdin` returns `session-dead, queued:false` for a dead session), so that path has the same gap for its own `carried`. It is named here and left unfixed: the recycle repoints the engine id and wipes the conversation, so replaying alert text into a fresh engine is a product decision, not a regression of this card.

## Decisions

1. On a throwing `resume()` the upgrade stashes the non-durable carried entries in `SessionService.strandedCompanionCarry` (in memory, per session id, bounded to 100) before rethrowing. Durable (`onDeliver`) entries are not stashed: the next resume re-drives them from the DB, and stashing them too would deliver them twice.
2. `resume()` replays the stash right after its spawn try/catch succeeds (`replayStrandedCompanionCarry`), removing the map entry BEFORE requeueing, so a replay happens once. The replay uses the same fresh-Live tail as the upgrade's own post-resume requeue (`mintedAtGen` omitted, `ownerTextSeq: null`), shared as `requeueCarriedAcrossResume`. It runs best-effort: a failure there never turns a live spawn into a reported failure.
3. In-memory only: a daemon restart between the failed upgrade and the next resume loses the stash. A non-durable message never survived a restart before either (`getPersistablePendingSnapshot` covers a LIVE pty's queue).

## Do not

- Do not requeue onto the dead pty in the catch: `enqueueStdin` drops it silently.
- Do not stash a durable (`onDeliver`) entry: it would be delivered once by the stash and again by the DB re-drive.
- Do not drop the map entry after the requeue instead of before: a requeue that throws midway would then replay twice on the next resume.
- Do not move the replay before the spawn: the entries need the fresh Live to land on.

## Tests

`packages/daemon/test/companion-upgrade-failed-resume-keeps-carried.mjs`.
