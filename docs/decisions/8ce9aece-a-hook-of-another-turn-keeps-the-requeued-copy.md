# 8ce9aece: a hook of another turn keeps the re-queued copy, and another turn stays on record

Follows c4734171. Two ways a message could still be lost without a word.

## The re-queued copy

A submit whose Enter was never confirmed is given up and queued again. A later hook removes that copy when it shows the turn did run. Matching by text is real proof (4a0af485, 7a64f16b, unchanged). Behind it stands a positional fallback that never looks at the text: any prompt hook, and any Stop, removed the oldest waiting copy. An engine `<task-notification>` therefore dropped whatever was waiting: a first prompt, a manager's direction, a person's line, a Loom warning. In the daemon's own logs the fallback had fired 3 times against 154 text matches, once on a hook that carried an earlier message.

The copy now stays when the hook is positively somebody else's:

- an engine notification's prompt hook,
- a whole EARLIER write of Loom's, as written or in the engine's wrapping, that is not the copy's own text,
- exactly the line a person typed at the terminal, which is not the copy's text.

"Stays" means no removal, no step in the queue of given-up generations and no composer-dirty reset. The notification and the earlier write also skip the composer reset in the two hook handlers: with a second copy waiting, that reset left the composer without an owner and the copy was never typed. A person's line reported alone proves the composer no longer held Loom's text, so there the composer is taken as empty and the waiting copies' lineage marks are released, and the body is written again instead of a bare Enter. The release matters when a later give-up puts its own text into the composer before the copy is due: a still-marked copy then refuses to write, spends its budget and is parked.

## A turn confirms at its prompt hook, not again at its Stop

A Stop carries no text, so it removed the oldest waiting copy whatever its turn was. That undid the rules above one hook later, and it was also wrong before them: after one of two waiting copies was confirmed by its text, that turn's Stop removed the other.

A turn is DECIDED when its prompt hook confirmed a copy by text, removed one by position, or was positively somebody else's. The Stop of a decided turn removes no copy. It only drops generations with no waiting copy from the front of the queue, so that a kept copy's old generation cannot stand in front of the next one. It does that at a Stop only: at a prompt hook, two unplaced hooks of one turn then removed two copies.

The LAST prompt hook of a turn decides; the mark is never sticky. A turn with no prompt hook, or whose hook was declined (same text in two batches, or a newer write with the same text), is not decided: its Stop acts as before.

The mark is kept on the session's `Live` entry. A resume or a restart starts a new entry without it.

The same words sent twice cannot be told apart: a hook with that text removes the waiting second copy, also if it was in truth a late echo of the first.

## Another turn before the first prompt was taken

`confirmed` cleared `otherTurnAt` when it recorded the first prompt as taken. A process that died before the prompt was saved then counted the other turn's transcript record as the prompt's, and the row was deleted. The field is now kept. With it, a turn in the transcript proves nothing (`unchecked`), and a transcript with no turn at all still means `lost`. A `lost` row with another turn on record becomes `unchecked` when a turn from before the loss turns up, so it neither repeats "no trace" nor closes.

Accepted cost: a healthy session with another line before its first prompt, restarted during that first turn, is now told it could not be checked.

A row stored before this change had the field cleared and cannot be rebuilt: it behaves as before.

## Known limits (none loses more than before this change)

- Our turn ran, its own prompt hook was lost, and another hook fell into it: the copy is kept. The retype is a bare Enter, which starts nothing in an emptied composer. Twice at worst, and twice is the lesser harm against lost.
- A Stop that arrives after the next turn's prompt hook is read by that turn's mark.
- A Stop that arrives after a healed busy state, when the next message was already given up, is read as that message's.
- A re-rendered hook for a copy behind another removes the front copy instead of its own.
- A healthy session judged during its first turn, with another line before its prompt, stays `unchecked` when that turn completes, and is asked again at the next boot.

## Not covered

- A prompt nobody can place (history recall, say) still removes the copy, and so does the Stop of a turn whose prompt hook was lost.
- A notification's hook BEFORE the give-up stops the Enter retries, so nothing is queued again. It has its own card.
- No real engine was run: that a Stop follows a notification's turn is assumed. Codex was not looked at.

## Port

The Rust port has no give-up requeue yet. When card 6822dcf3 ports it, a hook of another turn (these four) must keep the copy.

## Do not

- Do not let an engine notification's hook, or the Stop of its turn, remove a re-queued copy or reset the composer's dirty state.
- Do not let the Stop of a decided turn remove a copy, and do not make the mark sticky: the last prompt hook decides.
- Do not drop copy-less generations at a prompt hook.
- Do not require a text match before every removal: re-rendered and fused reports of our own text would be sent again.
- Do not keep a copy for a hook that reports the copy's own text, however else that text was also written.
- Do not clear `otherTurnAt` when the first prompt is recorded as taken.
- Do not repeat "lost" for a row with another turn once a turn from before the loss is there, and do not close it either.
