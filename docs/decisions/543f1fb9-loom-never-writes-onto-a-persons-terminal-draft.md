# 543f1fb9 — Loom never writes a turn, or its Enter, onto a person's terminal draft

The rate-limit replay and the kickoff called `submit()` without asking whether somebody had half-typed text in that terminal, and the Enter retries and `worker_flush` pressed Enter without asking. With `!git ` half typed, the joined line or a retry Enter would very likely run as a shell command.

"Draft" below means `composerLen > 0`, or a human Enter the engine has not confirmed yet (`draftBlocksWrite`).

## The rule

- `submit()` checks first, above every state change. A blocked turn goes to the front of `live.pending` and `drainPending` delivers it: at once when the draft is deleted, after the person's own turn when it is sent.
- A draft that appears while a turn's first Enter is still unwritten gets the turn back at once (below).
- Otherwise `fireEnterAndVerify` skips only the Enter write. Its timer and give-up ladder run on.
- `flushComposer` asks for the draft first, answers `human-draft` and writes nothing.
- A held replay (`replayHold`) goes out alone, in both drain branches, without bundled FYI notices. A usage limit does not replay a turn whose copy is already queued, asked by identity (`logicalId`), not by text.
- A held kickoff keeps its latch (`kickoffPending.queued`), and the spawn's optimistic busy is cleared so the queue reads `human-draft`.

## What a held replay remembers

`lastPrompt` may itself be a joined turn. It is held as ONE entry with the head member's `logicalId`; every member's give-up hook is called if it is ever exhausted. First-prompt bookkeeping therefore sees only the head id on the replay, which is where a kickoff stands (the members were marked written at their first write). The own-notice exemption is derived from the joined text, so a prompt-mismatch notice that was not at the head loses it.

A held replay does not carry the web composer's `commandStart` mark (card 4050bdf1), so an owner's `!cmd` that was replayed through a draft arrives as text.

## A draft before the first Enter: the turn is given back

`writeStdin` gives the turn back the moment a draft appears (`giveBackUnentered`), not at the Enter's moment. A prompt hook can arrive in between (the person clears their line, types their own and presses Enter); it would confirm a turn that was never sent, and the text would be lost and booked as delivered. From the give-back on, no Enter of ours is outstanding, so no later hook credits it unless it reports the written text itself (that also removes the copy). The check in `fireEnterAndVerify` stays as a second fence.

The turn is requeued: framed as a possible duplicate, held for the give-up hold, no requeue budget, no composer-owner mark, no place in `giveUpConfirmQueue`, so only a content match removes it. A replay with no queued entry behind it takes the same road. A given-back replay is marked `replayHold` on every member, so a joined one goes out again member by member.

The paste itself is not cut: a body already being written is finished, so the bracket closes, and `busy` stays up until then. If the draft appears during the clearing burst, the burst stops and no body is written.

Whoever already decided `busy` keeps the say (card 08ac0e79's rule). A give-back lowers `busy` only if no hook had confirmed; a prompt hook that lands while a given-back body is still being written takes the pending release over.

A hook that carries our text before our first Enter (the person pressed Enter on an empty line of theirs) ends the pending state: our text went, once.

| The person, or an event, before our first Enter | Loom's text |
|---|---|
| draft appears | given back at once |
| then Ctrl-U, an own line, Enter | kept; their line is attributed to them |
| then a task notification or a Stop | kept; credits nothing |
| then a modal | the Enter chain has already ended; the release only drains |
| presses Enter on both texts | once with theirs, then once framed |
| backspaces only their own characters | after the hold, the old pasted copy and the framed one go out in one turn |
| clears the whole box (Ctrl-U) and sends nothing | framed, once, after the hold |
| presses Enter alone, no draft | goes early, once |
| types two keys | given back once |
| redirects or stops the session | dropped; nothing returns |

## A later Enter withheld

A retry is withheld, or the first Enter is withheld because the person's own Enter is not yet confirmed (no draft). Nothing is given back at that moment: often the first Enter did work and only its hook is late. The ladder runs on and ends in the same requeue: no budget, no composer-owner mark, and no place in `giveUpConfirmQueue` even when an earlier Enter was written, so only a content match removes the copy.

A hook can end the ladder before that. So while the turn is unconfirmed and an Enter of it was withheld:

- A prompt hook counts as ours only if it carries the text (`provesOurTurn`): as written or in a recognised framing, or contained in the report when the written text has at least 64 characters (the mismatch detector's own bound; a shorter text is found in other lines by chance). A report that is wholly an engine notification counts only as written or framed, never by containment: it can quote the text.
- A Stop or StopFailure carries no prompt, so it never counts.

Otherwise the turn is taken back first, before any credit, FYI tick or kickoff "taken", and the hook is read as somebody else's. A withheld turn comes back once per generation; an ordinary give-up of the same generation before it is not counted (see "Known and not handled"). Costs, one framed copy each: a short text sent together with the person's keys; our own turn whose prompt hook was lost; a report the engine re-rendered in a form we do not know. A usage-limit StopFailure leaves the copy queued under the turn's identity, so the lift replays nothing on top of it.

While a draft is still there when Loom gives up, it does not mark the composer dirty, so it sends no backspaces later. If the person then removes only their own part, their composer still holds Loom's old copy, and the framed one is written after it: both go out in one turn.

## Before this card, and now

Before, Loom wrote its Enter about 150 ms after the paste (longer for a big one) and again on each retry, whatever had been typed.

| The way | Before | Now |
|---|---|---|
| draft already there at a replay or kickoff | pasted onto it and sent with it | held; nothing written |
| draft typed before the first Enter | sent with it | given back; per the table above, once or once more framed |
| draft typed before a retry Enter | sent | not sent; requeued, framed |
| draft, then sent by the person | (Loom had already sent it) | with theirs, then again framed |
| draft, then the box cleared (Ctrl-U) | (same) | once, framed, after the hold |
| draft, then only their characters backspaced | (same) | old copy and framed copy in one turn |
| nothing for hours | (same) | waits; the queue shows "human-draft" and the owner gets the unsent-text item |

The extra framed copies are accepted: a repeat the reader can recognise is better than a lost turn or a half line run as a command. A turn that comes back waits out its give-up hold, so other queued messages can go out before it, also before a kickoff.

## Terminal replies

A held kickoff makes a false draft expensive. A viewer's terminal answers queries over the same stdin channel, so `terminalReplyLength` (one function, all three trackers) skips OSC/DCS/APC/PM strings that carry their terminator, the X10 and SGR mouse reports, focus reports and the CSI reports. Whether the CLI sends such a query is unverified.

## A held first or repeated message is said once

A key a boot dialog or a modal swallowed still counts as a draft, so a kickoff or a limit replay can wait behind a character nobody sees. Delivery does not change. After `HELD_TURN_NOTICE_MS` (the web item's five minutes) the daemon says so once per hold: to the parent manager, or, with no manager, as a `held_turn_stalled` event the companion push reads. The web already shows its own "unsent text" item, so no second one is added there. A held `worker_message` is not said, as before.

Possible follow-up, not done: do not count keys typed at a known boot dialog. Open question: which dialogs take a digit without Enter.

## Ctrl-U behind `!`

A draft that began with `!` keeps one unit on Ctrl-U, because the composer may stay in shell mode (unverified). If it does not, the cost is one extra backspace, and the held-turn notice says so.

## Do not

- Do not move the check below any state change in `submit()`, or out to the callers.
- Do not give a draft tracker its own copy of the terminal-reply list.
- Do not count a withheld-Enter give-up against `GIVE_UP_REQUEUE_LIMIT`, or let it take a place in the positional confirm queue when no Enter was written: either one loses the text.
- Do not join a `replayHold` entry with anything.
- Do not wait for the Enter's moment to give back a turn whose first Enter is unwritten: a hook before it confirms a turn that was never sent.
- Do not end "our first Enter is unwritten" on any prompt hook, only on one that carries the written text.
- Do not let a hook confirm, credit or tick anything for an unconfirmed turn with a withheld Enter before `takeBackIfNotProven` has looked at it, and do not drop its length bound.
- Do not let an engine notification prove a turn by containment.
- Do not give a turn with a withheld Enter a place in the positional confirm queue, also after an earlier written Enter.
- Do not release `busy` while a given-back body is still being written: a second body would start between its chunks.

## Known and not handled

- A prompt hook or a Stop that arrives before our first Enter with no draft ends the Enter chain, and the pasted text stays unsent until somebody types (older than this card).
- The same loss exists after a first Enter that was written and swallowed, while no Enter has been withheld yet: a notification, or Ctrl-U, a pasted line and Enter between two attempts, confirms the turn, and a later Ctrl-U removes the text (older than this card).
- An ordinary give-up, then `worker_flush` of the same generation, then a draft: two framed copies can wait, and a pasted own line can remove both by their place in the positional queue.
- A Stop that takes a kickoff back after a lost prompt hook can still close its first-prompt record from the transcript: the copy is then only in memory, and a crash before delivery loses it unsaid.
- If the person's Enter sends our text before ours does and no hook reports it in a recognised form, the next key gives the turn back and it goes again, framed.
- A key typed while the body is still being written lands inside Loom's bracketed paste.
- A late hook of an earlier, identical write (the first run of a replayed text) reads as ours: it ends the pending state, and the next key no longer rescues the text.
- A usage-limit lift that finds the session stopping, drain-held or at a boot dialog queues the replay without `replayHold`: if a draft then holds it, nobody is told.

- Codex has no draft tracking, so none of this covers codex.
- A line brought back by history recall (Up arrow) or suggested by the CLI is not counted as a draft, and `!` followed by Enter reads as empty once the submit hold ends. A replay, a kickoff or a retry Enter can still land on such a line.
- The clearing burst before a paste is written in paced pieces. A draft that appears during it stops the burst and the paste; one that was freed again by the same chunk (`a` plus Enter) does not.
- `rate_limit_recovered` means the limit is lifted, not that the held text was delivered.
- A replay can go out twice when three things happen at once: the lift finds the session stopping, drain-held or at a boot dialog (so it queues without the `replayHold` mark), a draft keeps it queued, and a second usage limit comes before it drains.
- A crash loses a held text (memory only, as any queued system message). A graceful restart carries it.
- A redirect over a held kickoff drops the kickoff, and a redirect over Loom's own unconfirmed `!cmd` pastes behind it: separate cards.
- The `else` branch of `submit()` still guards a write with `composerLen > 0`; no caller reaches it.
