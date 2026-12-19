# cbb644e7 — a lone Esc and an Enter on an untrackable draft never free the composer

The raw-terminal draft trackers (`nextComposerLen`, `nextRawDraftState`, `nextRawDraftInexact`, `pty/host.ts`) used to treat a lone Esc and any bare Enter as "the draft was freed". `deferForHumanDraft` then stopped holding delivery while the composer still held the human's text, and the next Loom delivery was pasted onto it and submitted with the unfinished text fused in.

## What a real claude does (claude.exe v2.1.346, bare node-pty harness, 2026-12-12)

- A lone Esc KEEPS the typed text: with an `@` menu open, with a `/` menu open, and with no menu open (also after three Escs 1 to 2 s apart).
- Esc then Esc CLEARS the draft when the gap is 150 ms or 500 ms; at 900 ms it does not. A single-chunk `ESC ESC` also cleared it.
- Enter with an `@` menu open but nothing selected SUBMITS. Enter on a `/` menu executes the command (`/hel` ran `/help`, `/bt` ran `/btw`, `/ef` opened `/effort`); it never only completes.
- Down then Enter on an `@` suggestion ACCEPTS it: the composer held `hello @packaging\`, nothing was submitted, the tracker read 0.
- Enter in the Alt+P model picker over a draft answered the modal and left the draft in place.
- Fix round 1, same harness and version: Esc, 200 ms, Esc KEPT the draft with an `@` menu open (`hello @zz`), with a `/` menu open (`/he`), and while a haiku turn ran (`my unfinished draft` typed mid-turn; the first Esc interrupted). Esc, 200 ms, Esc, 200 ms, Esc with the `@` menu open CLEARED it: the first Esc closes the menu and the second starts a fresh pair.
- Esc during a running turn with a human submit queued INTERRUPTS and the queued prompt then ran; the composer was empty. Up (not Esc) with that submit queued pulled `yo` into the composer while the tracker stayed at 0.

## The rule

- A lone Esc is a no-op for all three trackers. Only the second Esc inside `DOUBLE_ESC_FREE_MS` (400) frees. 400 sits inside the measured clearing range; a future claude whose window is SHORTER than 400 ms is the unsafe direction, so re-measure when its double-Esc behaviour changes. A single-chunk `ESC ESC` keeps the old inexact/hold behaviour. The pair is EATEN (frees nothing) in two measured cases: the draft's current word holds a live `@` trigger or the whole draft is a leading-`/` word (the first Esc closed the menu; the next non-Esc key reopens it), and a turn is running or the first Esc landed during one (an uncertain hold, below). After an eaten menu pair the second Esc counts as the first of a new pair, so a third Esc frees as measured; after an eaten busy pair no window starts (that third-Esc case is unmeasured, so it takes the safe direction).
- A Tab or an arrow key (`isSuggestionNavKey`) while the draft holds a live `@`/leading-`/` trigger (`draftHasLiveTrigger`) marks the whole draft so far uncertain, the same hold as an uncertain Enter. Other inexact drafts are NOT floored: a paste then backspace-all still frees.
- Every hold records its ORIGIN (`composerUncertainOrigin`). An Enter-born hold (an uncertain Enter) is released by the next UserPromptSubmit. A key-born hold (Tab/arrow on a trigger, an eaten busy Esc pair, the Up-arrow hold, an eaten pair over a held or inexact draft) is NOT: its own submit always passes through an Enter that re-snapshots it as Enter-born, so a UserPromptSubmit that arrives first belongs to another turn (e.g. an earlier queued human prompt) and would drain a delivery onto the still-present text. A key-born hold releases only on Ctrl-U, Ctrl-C, or its own Enter. A session-page discard CAN release a hold, but only through the screen-verified Ctrl-U path of card 8eb004fb (`docs/decisions/8eb004fb-held-draft-visibility-and-screen-verified-discard.md`); the exact-draft DEL path never does. Prefer Ctrl-U: on an empty claude composer Ctrl-C arms the exit confirm.
- A double Esc never frees a draft while a hold is active or `rawDraftInexact` is true (`rawDraftText` is not the composer content there, so the trigger test cannot be trusted): it leaves or makes a key-born hold. Exact plain drafts keep the measured free.
- The uncertain portion is snapshotted when it begins (`composerUncertainLen`). A releasing UserPromptSubmit subtracts only that; text typed after the uncertain Enter stays dirty with its own exactness (`postUncertain`: a Tab/arrow on a trigger inside it becomes a fresh uncertain hold at the release). Backspaces floor at the snapshot, not at 1.
- An Enter outside a paste on a non-empty draft that is already inexact (or mid-discard) is an UNCERTAIN free: the length is held (`composerUncertainAt`), the draft stays inexact, no submit-hold is armed (the length already holds delivery). It releases ONLY on a UserPromptSubmit hook or a human Ctrl-U / Ctrl-C (never a double Esc, never a discard: see the origin bullet below).
- An Up arrow while a human raw submit landed during the current turn (`humanSubmittedDuringTurn`, reset by `setBusy(false)`) holds the same way. Esc is NOT held on that basis (it interrupts; it did not restore).

## Deliberate choices that depart from the first plan (lead-accepted)

- An uncertain Enter KEEPS capturing `lastRawSubmit` / `pendingRawOwnerSubmit`. Nearly every inexact draft is a paste, and a pasted submit is the dominant human flow; unsetting the capture would blind the paste-placeholder tripwire (card 0f9268cc) and drop owner-text attribution for pasted and arrow-edited submits. A false capture (an accepted suggestion, an answered modal) is harmless: attribution requires the engine's own `hook.prompt` to match exactly, and a mismatch is dropped with a marker (card 1262d003).
- An uncertain Enter arms NO `humanSubmitHeldUntil`. `composerLen` already holds delivery until the confirming UserPromptSubmit, and a timed hold outlives a human Ctrl-U release.

## Do not

- Do not release the uncertain hold on Stop: a running turn's own Stop would free a composer that still holds `@packaging\`. `pty-composer-esc-enter-uncertain.mjs` pins this.
- Do not hold on every Up or Esc during a busy turn: interrupting and walking away must still let Loom deliver.
- Do not narrow the lone-Esc rule to "only while a menu is open": Esc keeps the text with no menu open too.
- Do not let backspaces empty an uncertain draft: the tracker cannot see its text.

## Residuals (accepted, named)

- A human who closes a menu with Esc and clears the text some other way than Ctrl-U / Ctrl-C stays held until their next submit.
- A draft left uncertain by an Enter is discarded from the session page by the screen-verified Ctrl-U path (card 8eb004fb); the terminal recourse is unchanged: Ctrl-U (the safe one: on an empty claude composer Ctrl-C arms the exit confirm), Ctrl-C or their next submit.
- A local slash command that fires no UserPromptSubmit leaves the hold in place (the safe direction).
- A human who double-Escs to clear a pasted or held draft stays held until Ctrl-U/Ctrl-C or their next submit, and the drain-block shows "human-draft". In the worst case (an idle paste, then a double Esc that really clears claude's composer) a key-born hold sits over an EMPTY composer: every queued delivery waits until Ctrl-U or the next submit, and the only sign is the drain-block "human-draft". Card 8eb004fb made that visible (an attention item after a threshold) and discardable (a screen-verified Ctrl-U from the session page).
- For an Enter-born hold only, any UserPromptSubmit releases it, including one from an unrelated engine turn (a queued prompt the engine starts next).
- A paste followed by Enter (an inexact draft) is held until the engine's UserPromptSubmit arrives, then released.
- Not changed: an Up arrow with an empty composer and no queued submit (history recall) still leaves the tracker at 0 (card a33bdfc0's known gap).
- A Tab- or arrow-completed local slash command (`/model`, `/compact`, `/config`) fires no UserPromptSubmit, so its hold persists until the human's next submit, Ctrl-U or Ctrl-C. While held, the restart draft-loss note reports a draft, companion auto-recycle defers, and the session-page discard offers the screen-verified Ctrl-U clear (card 8eb004fb).
- Rust port: `loom-rust` has a `composer_dirty` hold (`HoldChange::ComposerDirty` in loom-session `actor.rs` / `phase.rs` / `plan_drain.rs`) but no keystroke draft tracker yet; the Lead files the sibling card at landing so the Rust tracker is born with the uncertain-on-Esc/Enter rule.
