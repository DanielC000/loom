# c4734171: close the last silent ways to lose a first prompt

Follows 96c8bd32. No prompt text is stored and nothing is started by itself.

## What was measured

claude 2.1.358 on Windows, a throwaway profile and a stand-in API:

- No transcript exists before the first submitted turn, so `--resume` answers "No conversation found". A 0-byte file answers the same.
- The prompt hook fires before the user record is written. Killed at the hook or just after it: no file (6 of 6). A confirmed hook is not a saved prompt.
- A first turn answered with 429 or 500 does leave a user record and does resume.

Not measured: a subscription login, Linux, macOS, codex.

## The rules

- An engine `<task-notification>` is nobody's turn: it is no user record for this purpose, and its prompt hook credits and marks nothing. The submit it consumed stays owed to the next prompt hook, or the kickoff's own hook would go uncredited.
- A `taken` row is lost only when the session is down, its engine id is known and its transcript holds no turn. A live session is never told so from `taken` alone, and an unreadable transcript is "could not check". That loss is marked with a `first_prompt_lost_after_taken` event before the verdict, because "taken, and nothing there now" may be a session that died right after the hook OR a transcript folder that was replaced after the work was done. It has its own sentence and is never called "never got".
- "Is there a transcript" is answered by 20ddf9da's `TranscriptLook`, shared per synchronous pass. On top of it only one thing: a 0-byte file is no conversation. A failed stat is "unknown".
- `resume()` refuses a 0-byte claude transcript while a first-prompt row exists (`EmptyTranscriptRefusal`, one static text that names the next step first, so the 200-character cut keeps it), and marks nothing `dead`: dead lets other parts treat the folder as finished, and 20ddf9da allows it only on `absent`. The refusal is final for a resume that waits for its folder (the file does not fill by itself); such a session was not taken down by any boot, so it is judged and told in that same pass. The owner's route, the boot reasons and the in-place dry run know it.
- A `lost` row is looked at again before it is repeated, whenever it has a write time. A user turn from then on and BEFORE the loss closes it: the transcript folder was away or replaced, and saying "no trace" would be false. A later turn does not count, because Loom's notice and a person's next line are turns too. No turn, an unreadable file or another turn recorded for the row: stays lost. A notice already sent is not taken back. The look happens where the row is judged (a resume, a lift, a boot's pass), not on a timer.
- After a notification used up a submit, a prompt hook takes its credit only if it reports what was written (as written, re-rendered, or in a recognised wrapping). Any other prompt leaves it owed until a match or the next submit.
- A transcript record is passed over as a notification when every text block in it is one by its tag, and also when it has at most one text block and the engine's own `origin` says notification.
- A waiting resume that ends on a refusal judges and tells the first prompt there, whatever the refusal: no boot took the session down, so nothing later would, and a missing file is what a kill at the prompt hook leaves. No loss is told once a newer worker has the card; `resume()` asks about the card only after its transcript checks, so the retry asks for itself. The manager hears of each ended wait: by the loss, by the input handed back or, with neither, by one "no longer waits" notice. Input and a loss together are two facts and two messages. A spawn for the card that is in flight decides nothing: the entry stays listed for the next retry. With no loss to say and the folder still there, the notice tells the manager to look before the card is spawned again. A wait that ends because the worktree is gone judges nothing (see "Known limit").
- Spawn advice is given for `lost` only, never for `unchecked`; it says to look at the worktree and commits first, to spawn only if nothing was done, and otherwise to ask the owner. A live session is never told to spawn beside it.
- At a pause lift, a held session without a conversation is named apart from those `worker_resume` can continue, because it cannot.
- A second give-up of one kickoff root stays quiet, as before (ba9225f0, 085d9422). See "Why a repeated give-up is not said again".
- A deliberate stop or kill-all keeps the row (96c8bd32 already stays quiet about a stopped session). Ending it there made stop-then-resume silent about a lost prompt. Each resume that finds the loss tells the session; the manager is told once.

## Known limit

A wait that ends because the worktree is gone judges no first prompt: the manager hears that the worktree is gone, not that a first prompt was lost with it.

A held worker whose first prompt was replaced by newer direction is listed for `worker_resume`; with no transcript that resume fails.

A transcript root that was moved away and replaced, into which a Loom session has already written, reads `absent` (20ddf9da's known limit), so a session whose work was done can be judged `lost`. No second proof was added; the sentence for a taken prompt, with its look-first condition, is what is true in both cases.

## Why a repeated give-up is not said again

It was asked for, built and taken out again. Saying it each time breaks the "once" of ba9225f0 / 085d9422: two independent chains can park the same kickoff root (an auto-joined resend), and the manager would be told twice (`kickoff-giveup-exhausted.mjs`, S13). The case it was meant for, one session being started again under the same root, belonged to the fresh start that was not built. The author and the review of this card found no other path that needs a second notice, and no endless repeat.

## Why not store the prompt and start the session again

Weighed and not built. Its review found, by running it: a missing engine id does not mean no turn ran, a paused copy could start beside the fresh one, a card could be done or somebody else's, and deleted text stays in the database file. The manager holds the kickoff, the card holds the task, and the loss is loud.

## Do not

- Do not say a repeated give-up of one kickoff root again.
- Do not call a `taken` session lost while it is alive.
- Do not read a failed stat or read as "no conversation".
- Do not advise `worker_resume` or `worker_message` for a session without a conversation.
- Do not advise a spawn for `unchecked`, or without the look first.
- Do not mark a session `dead` for an empty transcript.
- Do not end a first-prompt row because a session was stopped.
- Do not repeat a `lost` verdict without looking again, and do not count a turn from after the loss.
- Do not credit an owed submit to a prompt that does not report what was written, and do not compare it with `===`.
