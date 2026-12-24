# 96c8bd32: say when a session's first prompt was lost

A first prompt is delivered after the session is ready and held only in memory (0050a17e), so a daemon that dies before the engine takes it loses it. The session was then resumed and told to carry on, and often nobody heard. This card makes the loss loud. Storing the text and delivering it again is card c4734171.

The two faults that matter most: telling a healthy session it lost its instructions, and a loss nobody hears of. Each rule therefore sits at one place every route passes.

## The record

One row per session in `first_prompts`, replaced at each new first prompt: `given`, `taken`, `lost`, `unchecked` or `ended`, with times. Never any text. It is not part of `Session` and no REST, MCP, event or log carries it.

- `given` at `PtyHost.spawn`, before the launch, for every role that gets a first prompt (never a run). A launch that fails (a throw, or an exit with no pid) puts the replaced row back. That replaced row is held in memory only.
- `written` keeps the first write time.
- `taken` when a confirmed turn carries the kickoff's own identity. The first completed turn deletes the row.
- `other_turn_at`: something other than the written kickoff was written, or a turn without it was confirmed (a person's typing is only ever confirmed). From then on a user turn in the transcript proves nothing. Marking at the write matters: that turn's prompt hook may never come.
- A completed turn on a written, unmarked `given` row asks the transcript, and a user turn since the write closes the row (only the kickoff's own hook was lost). This is safe ONLY because every other turn is marked first.

## The judge

`judgeFirstPrompt` judges inside `resume()`, at both boots, at a pause lift and at a usage-limit release.

- A copy that can still be delivered (queue, parked stash, durable row, restart intent): no claim.
- Never written: `lost`, no transcript needed.
- Written: a user turn since the write means it arrived, no turn means `lost`, and an unreadable transcript, a command turn, codex, or any confirmed other turn means `unchecked`.
- Every reader of "a user turn since X": `judgeFirstPrompt` and `adoptCarriedFirstPrompt` ignore the transcript once another turn is recorded. The `taken` branch may still read it, because the hook already confirmed the kickoff itself. The once-only list of sessions from before the record only asks a person to check, and states nothing.

A restart intent's copy is taken over (`adoptRestartIntent`, called as soon as the intent is read) before anything can resume: shown by the transcript means it is dropped, otherwise it is replayed.

The closing pass of a boot judges what is not running and was taken down by this restart or crash, was filed and not yet told, or has a `session_died` newer than the prompt with no later resume, retirement or park.

## A read or write that fails

Each boot pass (the intent takeover, the judging pass, the older sessions' list, the closing pass) takes one session at a time: a failure never stops the boot or the other sessions. The session is "could not be checked", never "nothing was lost". Its record is not touched. A session that a later step of the same boot reads successfully is not reported.

- At the end of the boot the rest are said: one notice to each live manager listing its workers, and one owner alert listing all the others. Nothing about them is read again to say it.
- There is at most one owner alert open. It and its end are filed under a name that no session has, so no deletion takes either away. It gains new sessions and ends when every listed session has been read or deleted. Its text may still list a session already read or deleted. It belongs to no project: project event searches and project webhooks do not carry it, and a Companion is told only of the listed sessions in its own scope. A damaged list of its sessions counts as empty, so the alert then stays until dismissed or replaced by the next one.
- A session in the owner's alert joins the next boot's closing pass, running before that boot or not. A session in a manager's notice is looked at again only if it is resumed or a boot takes it down; otherwise the manager's own reading of its transcript is what is left.
- The closing pass reads what the boot took down one record at a time, so a list that cannot be read hides none of those. Records it only knows from the list are then not seen until a boot that can list them.
- A restart intent carries each queued first prompt's identity, so the copy is replayed under it even when the record cannot be read.
- If recording "told" for a manager notice fails, the rest of the note goes without the first-prompt lines and the rows stay untold.

Limits that leave only a log line with the session id: a failed read when a pause is lifted, a failed write of the record at a launch, any other failed check outside a boot, and a notice or alert that cannot itself be written.

## Telling

- The session reads the notice instead of any "continue" text. `unchecked` adds one conditional sentence and is asked once. A session's own notice never moves to a successor. Nothing is typed into a parked session.
- A worker's manager is told with one combined notice. It is told only when the turn carrying that notice is confirmed. A second telling is held back only while the notice can still reach a RUNNING manager: queued, a durable row, or written to that same process until its next completed turn.
- With no running manager, and for sessions nobody manages, the owner is told through the dropped-kickoff alert. It shows for a session that is down or archived, and the daemon files the resolve on repair, deletion and replacement.
- Direction ends a loss when it is new (not replayed or redelivered) and from the owner, a person at the terminal, the owner's Companion, a platform session, or the worker's manager or one it replaced.

## Named limits

- Sessions from before the record are quiet; they are listed once ("please check"; a fork may appear).
- A session with no `session_died` (auditor, workspace auditor, setup, plain, or without an engine id) that dies by itself before taking its prompt stays quiet at a later restart. It is judged when resumed.
- A worker or manager whose watchdog resume attempts are used up is judged when resumed.
- A replayed kickoff that had arrived after all is delivered twice, as before this card (another turn was confirmed, so the transcript could not say).
- A second delivery is also possible when the kickoff was taken between the intent's snapshot and the exit AND the takeover read at boot then fails.
- A person's submit while a given-up kickoff is queued can make the host count it as sent and drop the queued copy (host behaviour from before this card): the verdict is then `unchecked`.
- A turn that was neither written by Loom through a queued entry nor confirmed (typing whose prompt hook is lost) is not known to be another's: its transcript record reads as the kickoff's.
- If the kickoff vanishes and the next turn is a person's own typing or the engine's own notification, it can pass in silence: when that turn's hook is lost, or when it comes while the kickoff is still unconfirmed (follow-up card c4734171).
- A kickoff whose late hook text is cut in half gives `unchecked` for a healthy worker, never `lost`.
- A manager that dies after its notice was queued: the owner is told at the next resume or boot.
- A person who types while a given-up kickoff is queued: it is said aloud, but only at the next restart or resume.
- Direction confirmed and the daemon dying before `ended` is written: one wrong notice at the next restart.
- Codex typing in the terminal is not seen as direction.
- A manager that was down and comes back may also read the queued notice: told twice.
- A told manager's notice row retired later is not told again.
- Direction queued after the filing and replayed by a second restart counts as old.
- A prompt recalled with the arrow key does not end a loss; plain typing does.
- A lost predecessor that gets its place back after a failed recycle stays quiet.
- A daemon death between a launch and its failure leaves the new row. For a Companion recycle the old conversation is already detached then, so the notice is true of what runs.
- A lost manager's Lead card may be filed twice after a death between the card and the alert.
- A dismissal of the alert lives in one browser. A wrongly matched hook could hide a loss.

## Do not

- Do not store or log prompt text.
- Do not tag a Loom notice `[loom:from-...]`, and do not judge any of this by `turnSeq` or by a notice's text.
- Do not word `unchecked` as a loss, and do not call a prompt "arrived" from the transcript once another turn was confirmed.
- Do not set `told_at` when a notice is typed or queued, only when its turn is confirmed (or with the owner's alert).
- Do not let a queued notice for a manager that is down hold back the owner.
- Do not judge a session that was stopped on purpose.
- Do not un-archive a session to show its alert.
- Do not decide any of this per caller: the places are `applyFirstPromptEvent`, `judgeFirstPrompt`, `adoptCarriedFirstPrompt`, `finishFirstPromptsAtBoot`, `claimFirstPromptLines` and `carryPendingToSuccessor`.
