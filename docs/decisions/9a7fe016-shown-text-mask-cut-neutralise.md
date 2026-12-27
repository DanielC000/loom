# 9a7fe016 — git's, a hook's and a file's text in a prompt: mask, rewrite, mask, cut, neutralise

A worker can write the shared `.git` (hooks, config) and commit any tree path, so a hook planted by one worker fires on the daemon's git calls for another's card. What git says then reaches a manager's or a worker's prompt. `git/shown-text.ts` is where such text is bounded, on top of the masker of `e06fa256`.

## Do not

- Do not cut before masking: a URL cut before its `@`, or a value cut from its key, is not recognised.
- Do not neutralise before a cut that drops the start: it can drop the backslash in front of a frame.
- Do not take a line out of a text and then mask it: mask the text, then take the line. A line cut off at its end is judged as cut (a password whose `@` stood on the next line).
- Do not remove, join or replace anything in front of the helpers of `git/shown-text.ts`: hand the rewrite in. They mask the text as written, rewrite, and mask again. A rewrite in front of the mask takes off the key or the `scheme://` (git's advice pattern runs to the next full stop, and a secret may hold one; a line break made a blank before the mask showed a password); one behind the last mask can make a key or an address out of what was none. Loom's own words go around the result, never into the rewrite.
- Do not make git's advice one pattern again: a worker chooses the text, and as one pattern it was quadratic (65,536 blanks held the thread for 5 s).
- Do not take the line breaks out of a gate's output: the lines glue into keys and addresses that were none, and a marker that is looked for at the start of a line is lost.
- Do not show a path that came from a file a worker writes (a re-cut note's, from the `gitdir:` line) without masking it, and do not put a path the masking changes into a command: say it in words.
- Do not take sequences out of a view of text that has been stripped already: hiding then depends on the mark that stands for a code (`maskCutStripped`; `test/mask-rows.mjs`, the generated mark rule).
- Do not take a control character out of a view ALONE where it begins or ends a sequence (ESC, BEL, a code's 8-bit introducer): the rest of the sequence reads as part of a value or a port, and text with no credential changes. The other controls (`LONE_CONTROLS`) do go, in a view that keeps the codes: a key split by one is read while a title behind it still holds what it holds.
- Do not show `matchLine` of `describeGitFailure`. It is what patterns read, and it holds what a hook said.
- Do not run a pattern on the shown text: match on `matchLine` or on the raw message.
- Do not pass a JSON parser's message on: it quotes a piece of the file, cut where it likes, which no masking can judge.
- Do not import `sessions/current-plan.ts` from a module that `git/bounded.ts` imports (`shown-text.ts`), or from `git/writer.ts`: import the leaf `sessions/neutralise-frames.ts`. The former closes an import cycle that makes modules fail to load when imported first. Other modules of `git/` still import `current-plan.ts`; that loads today.

- Do not mask only what is written, nor only what is left once codes are gone. `cleanedAndMasked` (`security/mask-credentials.ts`, under `scrub`, `scrubLines` and `scrubLastWritten`) finds credentials in both, maps the first onto the second and masks there; a find that was only code leaves no `***`. Stripping first loses keys (a CSI can end in a letter of `?token=`, a title can hold `_authToken=`); masking only as written leaves `***` for a code, with the value behind it.
- Do not leave a part of a code for a later step: that function takes out whole codes (`TERMINAL_CODES`, `security/invisible.ts`, the one set). A title there never takes the ESC of the code behind it. The invisible characters stay: a text without a credential keeps them.
- Do not let one reading of the codes replace another in the masker's views (`READINGS`): without the sequences a lone ESC leaves the next letter in its key (`_<ESC>authToken`), without whole codes a two-character escape or a device string goes, without the complete codes only, a key in a title without an end stays.
- `maskCredentials` and `maskCut` keep the codes and change nothing but the credential. A view's find that lies wholly inside one complete code, its key in front of that code, is not a value: a view that took only the ESC out read the code as one. Replace it by what the code HOLDS (a title's text, a device string's body, parameters no program writes), read from the match of `COMPLETE_CODES` that found the code and nothing else: a second pattern that ends earlier leaves the rest of it. Left as it is, `***` stands in a code for a later step to show.
- Do not drop such a find, and do not drop one whose key stands in the code with it: a key split by what only a view reads through is found by nothing else, outside the code or inside it, and a cut or an evicted front then takes the introducer off and shows what the code held.
- Judge the body of a title or a device string by itself too, without its controls and invisible characters (`CODE_BODIES`): a control splits a key there for every view that takes the code out whole. Bodies hold no introducer of one another, so this stays linear. A return is part of a body, as of a title: a key behind one is in it still.
- Do not let two patterns end a title differently without a reason: `UNSEEN_AT`, `COMPLETE_CODES`, `TERMINAL_CODES` and `TERMINAL_SEQUENCES` hold a return and U+009B. `test/mask-rows.mjs` (4f2) holds where each pattern ends, over every character.
- Do not pass a key over on the argument that its walk would end where an earlier one did (`values`, `valueStart`). It was done, and was false twice, each time showing a value: a key that starts inside a CSI's parameters can have its `=` outside the stretch the earlier walk went over, and a strict (`;`, `#`) key's walk can pass a blank that an earlier strict walk, which stepped over a title whole, stopped at. Every key's answer is that of its own whole walk.
- Do not walk the same way twice either: a key inside a title, repeated, made every walk read all the titles behind it, and put what they hold into the spans each time (time and memory with the square of the text). Walks JOIN: what is left of a walk depends only on where it stands and on whether a blank may be passed there, so a walk that arrives where an earlier one stood takes its end, and its value's start where that was set further on. Do not remember every place: 16 MiB of them went over a `Map`'s limit and threw. A walk is remembered at every `JOIN_EVERY`th place another can come to it, never inside a run of blanks and quotes, which is entered only at its start. The same holds for anything asked of a stretch behind the walk: ask by places (`endsWithin`). `test/mask-walks.mjs` compares the answers with those of whole walks.
- A title's body in `COMPLETE_CODES` holds no title introducer: with the end required there, a run of them was quadratic.
- Do not hand a text without a bound to the masker: it runs on the daemon's thread, and a planted hook chooses how long git's message is. `gitError` reads `maskableEnds` (the masked start and the whole lines of the end) and says that something was left out.
- Do not cut a line in front of the mask (`lookBeforeRetry`'s reason goes through `shownLine`).
- Do not let a generated check ask the masker under test what must be hidden: it then passes with one that masks nothing. It decides from what it built.
- A commit's subject is a worker's text: quote it through `shownLine`, as the "LANDED BEFORE" warning does (`test/merge-late-commit-review-solo.mjs`, S12). Why a look for a landing failed is masked where it is made (`lookUpLandedSquash`), since every caller shows it: its first line only, through `shownLine` as its siblings do, so a value behind a line break is not set beside its key. Subjects and errors that are still raw are listed under "Stays open".
- A function that joins breaks, or picks a part behind one, asks for the finds with those breaks as blanks (`joins`: `shownLine`, `shownOutputLine`, `gitError`): a key that a code holds is gone once the code is.
- The Rust port lacks (card `67123406`): looking through control characters, colour codes and invisible characters, also between the letters of `_auth`, and the order mask, rewrite, mask, cut, neutralise.
  These rows are TypeScript only (`test/mask-rows.mjs`); the shared fixture is unchanged.

- Do not put git's text into a reason ahead of the cleaned one (a branch for "would be overwritten", for an unconfirmed kill): a committed path can make git say anything, so every branch goes through the helper. The pattern that picks the branch still reads the raw text.
- Do not show a field of a re-cut note unmasked or unbounded: a worker can write the file.
- Do not write a repeated group whose alternatives can start on the same character: it backtracks exponentially, and a worker chooses the text (22 characters held the thread for a second, about 45 for good).
- Do not walk from each `_` over an unbounded gap: disjoint alternatives are not enough, that costs the square of the text. Look for plain `_auth` in views with the removed ranges kept, and map the hits back.
- Do not mask a value that shows nothing (a code, an invisible character): its `***` stands for the value, and the real one behind a blank, a tab or a line break is shown. `valueStart` alone decides it, over `UNSEEN_AT` (`security/invisible.ts`): a code that was not ended is nothing in its introducer only; what a title or a device string holds, and a CSI's parameters that no program writes (a number over three digits, more than 16 characters), are masked in a span of their own.
- Do not read on from each key or `=` to a far end: a chain of designations that end in `=`, walked from each, was quadratic (main too, since `7c8c302e6`).
- Do not judge a command before it is spelled as it is printed (`bashPath` turns `\` into `/` and takes away what made a `[loom:` harmless).
- Do not call a gate runner without `shownRunner` (`git/shown-text.ts`): an event, a verdict and a history row are written from its result, inside the callback that ran it.

Measured on the invisible-character change (by its reviewer): 964,981 generated texts, 180,802 different ones holding the secret, none shown more often by the new masker than by the old one.

## Where no prompt reads it (card `0b2e8ad2`)

The same words also reach the daemon log, events, the owner's outside chat and HTTP answers.

Do not:

- Do not neutralise or re-break an HTTP answer. It goes to a page and to people: `gateway/shown-errors.ts` masks only, so an answer without a credential is byte-identical. No HTTP error text was found that Loom writes into a session's prompt (`assets/hook-relay.mjs` posts and reads no answer); one that did would need the helpers above.
- Do not register a route or plugin in front of `maskErrorAnswers`: it keeps the handler and hooks that stood when it was added.
- Do not add a later `setErrorHandler` that answers by itself. Fastify chains them: one that passes the error on with `reply.send(error)` still reaches this one. One that sends a body of its own does not: a plain object with a status of 400 or more is still masked in the five fields, a string body or other fields are not.
- Do not send a thrown non-Error from inside the error handler as it is: that is an ordinary answer, status 200. Do what Fastify's handler does.
- Do not trust the stored push outcome, whatever its version says: a worker can write the file and choose what stands at its name. It is read with `readBoundedRegularFileSync` (1 MiB): never a stat and then a read, which a pipe or a device holds for good. Every refusal but "absent" (or `.git` being a file) is reported, in Loom's own words. The time must be `toISOString`'s shape, and the text is masked on every read. A record without `v` keeps state and time and its text is withheld.
- Do not open the record's name for writing: a planted link is written through and a pipe blocks. It is written beside the name, under a name with a random part (nobody plants it ahead, two daemons do not share it), and renamed over it. When that fails, an ordinary earlier record is removed and one line is logged; where another program holds the file (Windows) or `.git` cannot be written, it cannot be removed, the old outcome stands with its true old time, and the line says so. A crash between the write and the rename leaves a small `.tmp` file in `.git` that nothing clears.
- Do not log an unread record as a rejected push: no push is known to have failed.
- Do not answer the Companion with the raw branch after the yes: that answer can reach the same outside chat as the question.
- Do not rename the record's `ok`, `at` or `error`: an older Loom would read the failure as none.
- Do not let the mask of the push confirm reach what is pushed: only the two shown texts are masked.

What is masked, and by which function:

| text | function |
|---|---|
| `error`, `message`, `reason`, `detail`, `warning` of an answer with status 400 or more, and a thrown error | `maskedTail` |
| the stored push outcome, on read | `shownLine`, 600 |
| the reason of a quarantine raised in `git/writer.ts` and by the vault committer | `shownTail`, where it is composed |
| `inertText` (`git/toplevel.ts`) | `maskedHead`, rewrite, `maskCredentials`, cut |
| the push confirm's subject and branch, and the branch in the answer to the yes | `shownLine` then the cut; `maskName` |
| the key in a repo-config refusal's stored `cause` | `maskedHead` (two keys that differ only in a secret are one cause; an open episode with such a key is reported once more) |

Cost on 64 KiB, processor time on a busy PC, five runs of `maskedTail`: text without a `_`, `=` or `@` under 1 ms; zero-width characters 47 ms; a key inside a repeated title 77 ms (one run 157); `_auth` split by codes 47 ms.

A branch name is shown as written, so one with characters a reader cannot see is said to hold them; letters that only look alike are not judged. The owner's yes to a push is tied to the project and target, not to a branch or a commit: a card of its own. A masked copy of a thrown error keeps the original `stack`; it is not serialised, and the server has no logger (`GATEWAY_LOG_SERIALIZERS`).

The rows for a pipe and for a link to a file skip on Windows: not proved on Linux or macOS.

Not covered: an answer with status 200 and `{ ok: false, error }` (the git writes there use `gitError`), string bodies (the OAuth pages), websocket frames, latches and push records written before this. Over 64 KiB an answer keeps its end only, with the count in front.

## Choices

- The mask sits where the cut is, not at the notice: at the notice the text is already cut.
- A cut of the END after neutralising is safe, the backslash stands in front of the bracket.
- At most 64 KiB is masked. A head and a tail each drop the line their window cuts, whole, and when that line is all there is, they say so and how long the text was. A head that looked for a safe place to cut showed a password: a code can take the `//` of an address, and a device string's `/` reads as its end.
- A first line longer than 64 KiB is withheld whole, and that loss is accepted: the start of such a line cannot be judged safe. `gitError` then reads a line behind it in front of the note.
- Hook output and a thrown error keep their last 1500 characters, with Loom's own count of what was left out in front. The `spawn-failed` notice keeps its first 300, as before: a hook's reason at the end of a longer error is not in it.
- File names in remedy lists stay unmasked, so the commands can still be typed.
- A review folder's texts (`git/review-sparse.ts`, `f6e67afa`) go out masked at the four places git's words leave that module: what a folder lacks, a restore's `why` and `reason`, the cut-off advice, and every `firstLine`. The marker readers of `git/worktree-admin.ts` still cut a file system error to 300 characters in front of that mask.

## Gate and check output: who cleans it

Every local gate command goes through `shownRunner`: `outputTail` is `shownOutput` (lines kept, codes and controls gone, masked) and `failingTest` is `scrubLines` of the joined line, before anything is written. The fields the retry reads stay raw.

| output | reaches | cleaned by |
|---|---|---|
| solo merge gate | prompt, answer, event, verdict, history | `shownRunner`, then `shownOutput` / `scrub` again; `neutraliseLoomFrames` in the prompt |
| `run_gate` self-check | the same | the same |
| batch gate | answer (reason: `shownOutputLine`), event, verdict, history | `shownRunner` |
| ungated landing check | prompt (`shownOutputLine`), answer, event, verdict, history | `shownRunner` |
| deploy | answer, event, verdict, history | `shownRunner` |
| dist-importer check | prompt, event, verdict | `shownRunner` |
| self-check offloaded to a compute host | answer, verdict | `createMaskedTail` in `hosts/remote-run.ts`, then `shownOutput` |
| the same run's `host_gate` event, and a named job's `job_result` | event, answer | `createMaskedTail` after the host's own scrub ONLY: its codes and controls stay. No step of Loom's takes a character out of it afterwards (read, not tested) |
| a rebuild's output (`orchestration/restart.ts`) | answer | `scrubLines(dropCutLine(...))` |

The spill file of a run holds the raw output, as before.

## Rewrites behind the neutraliser

One was found that changes what is read: step (8) of a re-cut's way out, where `bashPath` respelled the path. The others swap a backtick or a `"` for `'` (`recut-marker.ts`), which makes no frame, key or address. Searched by grep in `packages/daemon/src` for `bashPath(` and for `.replace(`, `.split(` and `.join(` in the files that call a function of `git/shown-text.ts`, and by reading those calls. Templates that only compose text, and `mcp/`, `gateway/` and `vault/`, were not searched.

## Named limits

- A CSI's parameters behind a key that a CONTROL character splits (`_auth<U+0001>Token=<ESC>[770770770770A`): the key reads only once the codes are gone. `maskCredentials`, `maskCut` and `createMaskedTail` keep them; `scrub` and `scrubLines` take the code out.
- Through `lookFailure` only: what `maskCredentials` keeps inside a code (short digit groups as CSI parameters) shows once the ESC is taken out.
- A designation or a two-character escape with `_auth=` and a printable character directly behind it stays in the shown text (`(B_auth=***`): four rows of the shared fixture have it so.
- An address password that a lone return splits (`https://bot:<CR>secret@host`) is not recognised, also not by `gitError`: card `629c0896`.
- A return inside a secret splits it, as a blank does: `_authToken=PL<CR>UM77` masks the first part.
- A blank or a return behind a bare `;token=` or `#id_token=` is no value: a URL has none there, and code has.
- So a device string that is never ended (`ESC P`, `ESC X`, `ESC ^`, `ESC _`), then a blank, then a value, behind a `;` or `#` key, shows the value: `scrubLines` shows `#id_token=ESC P PLUM77 ok` as `#id_token= PLUM77 ok`. The introducer is nothing, so what follows it is that blank. An earlier masker (`84de8b7d5`) hid it, by reading what a code holds with a second pattern that ran past the code.
- A code that takes a character of a key or its separator leaves no key: a letter in the middle (`_au<ESC>[thToken=`), and also the first character or the `?`/`;` where a second code or a control stands behind the first (`ESC[?<U+000F>token=`, `ESC[;<U+000E>token=`, `ESC[?<ESC>[0mtoken=`, `ESC[_<U+0001>authToken=`): the name that is left is shown with its value.
- A failing-test line is stripped of colour codes before it is masked (the gate runner's `stripAnsi` in `maskCutStripped`): `ESC[;token=x` shows as `oken=x` there, though `scrubLines` hides it. Only `_auth` keys are marked against this.
- `joins` does not reach across `shownRunner`: it cleans a runner's output without them, so a key inside a title, a line break, then the value, shows the value in the one-line reason made from that output.
- A credential at the end of a title, before its BEL, costs the rest of its line: the mask takes the BEL with the value, and the title then runs on.
- A run of three slashes is no address. Taking out `ESC \` between `/` and `//` makes one; the address as written is still found unless a line break also cuts it.
- `_auth<U+009B>Token=` loses a letter to the code, as a terminal reads it.
- A printed line of a test behind a return and two blanks forges a timeout entry: the stored tail has the return as a line feed, so the two cannot be told apart. It changes the warning's words only, never the retry, its result or the landing.
- Several views and two finds make a text with codes or invisible characters dearer than before. Largest of 50 repeated shapes, on a busy PC, one run each: 64 KiB, 290 ms (`shownLine`, zero-width characters; before 150 ms); 1 MiB through `maskCut`, 1.3 s (before 0.8 s). Every generated shape of 64 KiB (every key kind in every container, split and filled: `test/mask-linear.mjs`) takes under 0.3 s through `scrubLines`, and its cost grows with its length (twice the length at most about twice the processor time; a square that costs under 0.12 s at 64 KiB would not be seen); with every key walking the whole way, a key inside a repeated title took the square of the text. The shown functions and `gitError` mask at most their 64 KiB window (`gitError` the end as well), and the gate runner gives `maskCut` lines of its own bounded tail. `maskName` (a git config key) and `scrub` of a yarn rc key have no bound of their own.
- A title that holds a lone return is two lines to whoever masks by lines (`LINE_BREAK`): the gate's failure block and first-failure window show what stands behind the return, as for `_authToken=<CR>secret` in plain text. A tail cut behind the return does not: `growCutStart` keeps what stands in front of a lone return while it fits in 4096 characters. A line longer than that LOSES what stands in front of its last return, and a value behind it is then shown in a tail cut behind that return (`_authToken=ESC]0;`, 4096 characters, a return, the value). A tail cut in front of the return still does.
- Other characters that split a key at a title are not looked through: with the key in front and the value in the title (or in the next one, or behind it): VT, FF, BEL, U+0090, U+0098, U+009B to U+009F, U+2028, U+2029; with both in one title: BEL, U+0090, U+0098, U+009C, U+009D, U+009E, U+009F. `scrubLines` hides most of the first two; it shows a value BEHIND a title, whose key leaves with the title. `LONE_CONTROLS` leaves these out on purpose.
- `maskCutStripped` does not look through control characters: a key split by one is none to it. Its two callers are the gate runner's failing-test line and first-failure window, and every gate caller runs behind `shownRunner`, whose `scrubLines` takes the controls out and masks. No stored or shown text comes from it directly.
- Rows stored before this change are shown as they were stored.

## What `maskCredentials` and `maskCut` leave, and who meets it

Both keep a CSI's parameters when a program could write them (numbers of at most three digits, at most 16 characters): 11 existing rows pin `ESC[32m` behind a key, and 2 pin `ESC[2K`. So `_auth=<ESC>[123;456m` keeps the digits inside its code. They matter only where a later step takes the ESC out alone.

| caller | what follows |
|---|---|
| the gate runner (`maskCut`, `maskCutStripped`) | `shownRunner`: `scrubLines` takes the whole code |
| a compute host's tail (`createMaskedTail`) | nothing takes a character out: the code stays whole |
| `foreignName` (`sessions/service.ts`) | `showName` writes an ESC as `\u001b`, it does not take it out |
| `lookFailure` (`sessions/service.ts`) | `neutraliseOneLineText` takes the ESC alone. Named limit |

## Cuts that stand in front of a mask, or have none

Read by grep for `.slice(` and `sliceByCodePoints` in `git/` and `orchestration/`. Cut to a line and only then masked, or never masked (card `d592914d`'s `e.message` reasons): `git/worktrees.ts` the review-worktree refusal (`unreadable`), the worktree lock-state errors, the rename-failed message, the sweep's console lines and `firstLine`; `git/reader.ts`; `git/reuse-look.ts` (`u.unread`, 500 characters). The gate runner's and the rebuild's caps come behind their masks.

## Who picks a part of a masked text

| function | what it picks | why that is safe |
|---|---|---|
| `shownLine` | the first line | the returns are joined in front of a second mask |
| `gitError` (`scrubLastWritten`) | one part of a written-over line | both finds are also made with the returns as blanks |
| `shownHead`, `shownTail` | a start or an end | cut behind the masks: a cut takes away, it uncovers nothing |

## Expectations changed in `test/mask-rows.mjs` (TypeScript only; the shared fixture is unchanged)

"a code that ends a title, then a key", "...a quoted key and a BEL", "...a URL" and "a harmless line behind a title is not lost", each through `scrubLines`, `scrub` and `scrubLastWritten`: the input is `ESC]0;x=` (no end), then a code. The old text began `[32m` or `[m`, the rest of that code, whose ESC the title had taken. The new text is the old one without those characters and nothing else: the masked value and its key are as before.

In `test/shown-text.mjs`, "first line beyond the window" now expects the line withheld, not a head up to its `//`. In `test/child-output-mask.mjs`, `growCutStart` keeps what stands in front of a lone return.

## Refuted

- An odd file name in a merge conflict does not reach the notice: both merge functions answer a conflict without a name.
- A head cut after neutralising is no defect.

## Stays open

Still raw, for card `d592914d` (lines of this change):

- `git/worktrees.ts`: in `mergeMainIntoWorktree`, a quarantine's own message and an unconfirmed `merge --quit` or `merge --abort`; in `mergeTreeVerdict`, the `merge-tree` error (its white space joined BEFORE any mask); in `autoForwardStaleBase`, the forward's reason; every `cleanup.message`.
- `git/batch-merge.ts`: in `landBranchCommitsIndividually` and `fastForwardCanonicalMain`, the quarantine messages and unconfirmed kills; the cleanup error appended to `fast-forward failed`.
- The other `e.message` reasons and console lines of those two files and of `sessions/service.ts`.

Commit subjects and errors that are still shown as they are, also for card `d592914d` (read, not run):

| place | reaches |
|---|---|
| `describeOwedFailure` (`git/worktrees.ts`), `f.subject` | the merge's reason, the review's refusal |
| the HTML-entity warning of the review (`sessions/service.ts`) | the same `warning` as LANDED BEFORE |
| `commitSubjects`, `ownTipSubject`, `ownNonTipCommitSubjects`, `lateRange.commits[].subject` | the review's answer |
| "Commits in between" (`sessions/service.ts`) | a stored owner notice and the re-adopt's answer |
| the last commit's `%h %s` (`orchestration/busy-worker-watcher.ts`) | a manager's nudge |
| `shippedMatch.subject` (`mcp/orchestration.ts`) | a warning to the manager |
| a raw `e.message` in `quoteUntrustedText` (`sessions/service.ts`) | a refusal |

The MCP answers (inline `{error}` and thrown errors, which agents read) have a card of their own. The vault committer's console lines are card `2f95c2eb`: its discovery-failure line prints git's raw message beside the masked refusal. Escape forms the masker does not strip: card `0b103b2f`.

No mutant covers `git/writer.ts`'s work-tree branch or the five `matchLine` sites: no text was found that could turn a row red there.

Tests: `packages/daemon/test/shown-text.mjs`, `mask-walks.mjs`, `mask-rows.mjs`, `mask-linear.mjs`.
