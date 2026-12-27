# 5184b47f — `question_resolve` records only the owner's newest message, once the engine has confirmed it

The agent picks `chosenOption` before it calls. Words it has not read can say the opposite, and recording them, or an older message, beside the option closes the owner's Request against the owner. Before this card the words became the owner's at the WRITE (so a turn the engine starts by itself could quote words the agent had not received), and a call while the owner's next message was still queued recorded the older one.

## The rule

- `question_resolve` records words only when the owner message with the NEWEST number is confirmed. The number is `ownerAttributionSeq`: every accepted composer message, raw Enter and dropped raw reply takes one. A message refused at the door takes none.
- **Confirmed** means a `UserPromptSubmit` reports the text Loom wrote with those words (`reportConfirmsWrite`: the recognised forms, also with both sides folded and trailing white space cut; never a substring or prefix). It is matched by text alone, whatever the generation says, so a late report of a first write confirms. A `Stop`, a task notification and a hook without a prompt confirm no written message. An older number never replaces a newer one.
- A raw terminal line is confirmed where record `1262d003` attributes it. `inbox_pull` confirms what it hands out.
- **Codex has no hook**, so its words are confirmed at the write, as before. They take a number, so a queued newer message withholds the older one.
- **No wait and no quote.** The handler reads and writes in one synchronous step, and the hook is delivered before its relay is answered.
- Only `question_resolve` reads this. `activeTurnOwnerText`, the recent-owner ring and the Companion's levers are unchanged; `decision_resolve`'s own write-time attribution is a separate card.
- **An edit of a queued message takes a number** (on both engines) and raises the successors, so a late report of the write from before the edit records nothing. This holds for every entry a person may edit. Only an edit of the NEWEST message keeps a known number and can be recorded. An edit of any other entry gets the unknown number: nothing is recorded until the owner sends something new, so a typo mended in an older message never becomes the owner's last word. An edit that changes nothing takes no number.
- The first report of the NEWEST message's write is never read as a terminal recall, even with nothing outstanding. A first report of an older write is: there a late report and a recall can't be told apart.
- A late report of a text that is positively Loom's (noted at the write: a warning notice, or a named non-composer sender, and no owner words) takes no number inside the owner's confirmed turn. A text of unknown origin, such as a restart replay, counts as maybe the owner's.
- A refusal names what holds now: a dropped terminal reply only while its marker is the newest number, otherwise the unconfirmed newer message.

## A recycle: a message one of the two never sees

- A session that has a successor records nothing from the chat.
- A message newly accepted by a session raises the number of every successor down the chain, looked up at that moment. No link is kept, so a resumed session loses nothing.
- A carry takes no words along; a carried owner message raises the recipient's number.
- A hand-back after a failed recycle raises the predecessor's number (the live reclaim, and a successor that died before its start). The two spawn-failure paths do not: they are synchronous, so nothing can have been typed. A hand-back at a daemon boot resumes a session that holds no words.

## What this costs

A refusal, where a reply was recorded before, when:
- the engine reports the text in a form Loom does not know (a placeholder, a terminal draft or leftover text fused to it, a lost character), or the hook is lost or has no prompt;
- the newest message was a composer slash command or `!` command, was deleted from the queue, was removed by a flush, or was joined with another sender's (`coalesceAgentMessages`);
- the newest message is still queued, which during a usage limit can last days.

The Request stays pending and the Requests inbox works. Each refusal tells the agent not to call again for now and to tell the owner that the Request is still open.

How often a hook fails to match is not known as a rate. The event `prompt_mismatch_unresolved` counts only what stayed unresolved for 10 minutes and says nothing about owner messages in particular; on 2026-12-27 this project held 62, most of the 20 newest in one burst on 2026-08-28, four since 2026-12-10, each reporting an earlier write of its session.

## Limits

- Two identical texts: the late report of an earlier write can confirm the owner's same words early. The words are still the owner's.
- A forged hook (the session holds its own token) can confirm.
- A sub-agent or a parallel call that chose before the reply was read passes once the hook has landed.
- A raw Enter with no rebuilt text (an image alone, or a recall while the engine is busy) takes no number until its hook. A raw line on codex takes none at all, as before.
- A raw answer to an on-screen prompt, or a typed slash command, takes a number and refuses until the next confirmed message.
- An older confirmed message that has nothing to do with a Request filed later can still be quoted (record `ca341979`).
- The newest confirmed message may be about something else ("also update the changelog", sent after the real answer). It is recorded as the note and the real answer is not.
- An owner who changes their mind by editing an older queued message is refused until they send a new one.
- A first report of an older write that arrives late, with nothing outstanding, takes a number, so a newer message still waiting is refused until the owner writes again.
- A late report of a non-owner write outside the owner's confirmed turn, or while a newer message is queued, takes a number too. It and the late first report of an older owner write refuse with a text about a terminal reply the owner did not type.
- Editing the newest message after mending an older one: the first edit raised the counter, so the newest gets the unknown number too. The same after a hand-back or any marker. Safe, and it ends with the next message.
- A late hook of a written-then-edited message can remove the edited copy from the queue (older than this card): the refusal then stands for a message that will not arrive.
- Unverified on a real engine (card 4a745da2): whether input typed while the engine runs a turn of its own gets its own prompt hook. If not, it is never confirmed, so it refuses.

## Against earlier records

- `2400d0bc`, changed: its follow-up "an active turn's words are returned whatever a later submit did" no longer holds for `question_resolve`. Its rank rule for the marker stands.
- `ca341979`, kept: one latest message, never a scan or a join. It must now also be the newest and confirmed.
- `308259e5`, kept: its Do not names a second confirm round-trip, and this is none.
- `d326c3c2`, changed: the refusal no longer rests on the marker; the marker chooses the wording.
- `1262d003`, kept for the raw line; its refusal texts changed.

## Do not

- Do not record words whose number is not the newest.
- Do not change the text of a queued message without raising the number, and give a known number only to an edit of the newest one.
- Do not confirm a written message from a `Stop`, from a hook without its text, or by a substring.
- Do not read `activeTurnOwnerText` or the recent-owner ring for `question_resolve`.
- Do not put an `await` between reading the reply and writing the answer.
- Do not carry words across a recycle or a resume; raise the number instead.
- Do not tell the agent that a message will reach it, or to ask the owner to repeat it.
