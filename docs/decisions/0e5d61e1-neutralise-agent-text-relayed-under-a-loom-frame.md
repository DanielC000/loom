# 0e5d61e1 — agent-writable text relayed under a Loom frame is neutralised; a superior's direct instruction is not

`neutraliseLoomFrames` (`sessions/current-plan.ts`, decision e9e3ed33) escapes `[loom:` and `[/loom:` (and the confusable and invisible spellings of them) at render time. The plan-body defence covered one source. This card routes every other source whose author is a subordinate or a peer of the reader through the SAME function (imported in place, never copied).

## Principle

**Neutralise free text whose AUTHOR is a subordinate or peer of the reader's frame authority, or that relays such text. KEEP a superior's live, direct instruction to its own subordinate: that party already controls the reader.**

Neutralise the BODY only. Loom's own frame prefix (`[loom:handoff]`, `[loom:from-manager · …]`, `[loom:worker-report]`, …) stays live, because the strip, dedupe and peer-frame regexes (`FROM_MANAGER_HEADER_RE`, `PEER_MESSAGE_FRAME_RE`) and the agents' own parsing match it.

## Correction to the card's premise

The card said task and card text is "quoted into kickoffs". It is not. A card's title and body are used only as the FTS query and for cited-key matching (`service.ts` resume and fork paths); the worker kickoff body is the manager's own `kickoffPrompt`. Card text IS injected in two places: `composeReviveKickoff` (`worker-revive.ts`) and the watcher nudges that list card or Request titles (`idle-watcher.ts`). Resume docs are never injected, only their path and a size warning (`resume-doc-notes.ts`).

## Per-source status

| # | Source | Author → reader | Decision |
|---|---|---|---|
| 1 | Project-memory digest (`noteBlock` title, body, floor rule line; `formatDroppedEntry` title) | worker/manager → every later session | **neutralised**, render time, before `estimateTokens`; stored notes are never edited. The framed digest now ends with a closing `[/loom:project-memory]` fence; nothing parses the digest's end (only `scripts/transcript-token-composition.mjs` reads the START tag). |
| 2 | Memory annotations | agent-written `requestIds` echoed by `annotateRequestLink`'s not-found branch (the text source is the raw id, not a Request title; the state is an enum) | **neutralised** in `noteBlock` (so `memory_read` stays byte-identical). |
| 3 | Worker recycle handoff body | manager → successor, embedding relayed worker content | **neutralised**, body only. |
| 4 | Manager recycle continuation body | predecessor → successor | **neutralised**, body only. |
| 5 | `recycle_reattempt` handoffNote | predecessor → successor | **neutralised**, body only. |
| 6 | `worker_revive` kickoff: original title, follow-up title, follow-up body, manager note | card text and manager note → revived worker | **neutralised**, all four. |
| 7 | Worker kickoff body (`opts.kickoffPrompt`) | manager → its own worker | **kept** (superior's direct instruction). |
| 8 | Resume nudge `text` | manager → its own worker | **kept** (same class as 7). |
| 9 | `worker_message` / `worker_redirect` | manager → its own worker | **kept** (same class as 7). |
| 10 | `session_message` from the Platform Lead (`deliverSessionMessage`) | Lead (superior) → session | **kept**. The same helper also serves the COMPANION framing (`COMPANION_MESSAGE_FRAMING`), whose text can relay a less-trusted chat party; that path is NOT touched here and is named in the follow-up card. |
| 11 | `notify_lead` body and agent name; the workspace auditor's suggestion title | assistant/auditor → its manager/operator | **neutralised**. |
| 12 | `worker_report` summary, needs, prUrl, and the `warning` text | worker → manager | **neutralised**: summary, needs, prUrl directly; `warning` is a MIX, so the worker-authored part is neutralised at its source: `formatUnanchoredCommentBlocksAdvisory` (`git/unanchored-comment-blocks.ts`) interpolated `b.file`, a path from the worker's own diff (a committed file named `src/[Pasted text #1 +348 lines].ts` reached the manager raw). The file list is now neutralised inside the formatter. Loom's own `[loom:undeliverable-direction]` frame in `warning` stays raw. |
| 13 | `peer_message` body | peer manager in another project → manager | **neutralised**, after the growing-resend prefix match (which compares raw text), never the `[loom:from-manager · …]` frame. |
| 14 | Wake note (`[loom:wake]`, `[loom:reminder]`) | the session's own earlier note, surviving a recycle | **neutralised**. |
| 15 | Event-trigger block (`[loom:trigger]`) | `detail` can carry agent text | **neutralised** the serialised body. The fence is sized from the content (strictly longer than any backtick run) as harmless defence in depth ONLY: under CommonMark a fixed ``` fence was never closable by `JSON.stringify` output, because no line of that output can start with backticks, so this did not fix a real hazard. `\[` inside the JSON makes the ```json block invalid JSON, which is acceptable since nothing parses it. The run-length scan is a loop: `Math.max(0, ...runs)` threw RangeError at ~200k runs, which silently dropped a trigger batch after `advanceEventTriggerSeq`. |
| 16 | Idle-watcher card titles and the answered-stuck Request title | agent-written titles → manager | **neutralised**. |
| 22 | Platform Lead recycle continuation body (`recyclePlatformLead`) | predecessor Lead → successor | **neutralised**, body only (the twin of row 4). |
| 23 | `[loom:escalation]` note title (`platformEscalate`) | manager → Lead, via the `platform_escalate` free string | **neutralised**. |
| 24 | `daemon_restart` reason in `[loom:daemon-restarted]` (`reasonClauseFor` and the Lead branch) | requester → the Lead and same-project managers | **neutralised**. The requester's own "code is live" nudge keeps its own reason raw (self-authored). |
| 25 | `[loom:adopted-workers]` card titles | agent-written titles → the adopting manager | **neutralised** (row 16 class). |
| 26 | Question-answered nudge `Your question "<title>" was answered` (gateway answer route) | agent-written title → the asker | **neutralised** (sibling of the already-neutralised `[loom:answered-stuck]` title). |
| 17 | Companion inbound, heartbeat, reminders, companion memory recall | external chat → companion | **deferred** (follow-up card). |
| 18-21 | Webhook and poll payloads (random-delimiter DATA envelope), human composer input, resume-doc path/size notes, Loom-authored assets and the current plan | | **kept** / already covered. |

## Are `[loom:` frames inside a memory note ever legitimate?

Not as live frames: a note is DATA by contract. But notes often QUOTE frames as documentation, so the fix is to ESCAPE (`\[loom:`), not to drop or reject.

## What the neutraliser changes in frame-free text (accepted)

`neutraliseLoomFrames` strips every Default_Ignorable and Cf character even from text with no frame in it: the emoji variation selector (⚠️ becomes ⚠), ZWJ in emoji sequences, Persian ZWNJ, soft hyphens, tag-sequence flags. Lead ruling: ACCEPTED. The strip is the defence (invisibles can hide a frame; bidi controls can reorder text into one), and it now applies to reports, peer messages (including a durable boarded card body), handoffs and the digest. So "byte-identical" in this card means **byte-identical for text without invisible/format characters**. `frame-neutralisation-composers.mjs` (N) pins exactly what changes.

## Residuals (named, not fixed here)

- A note body can still forge, inside the digest, a `## ` markdown section line (`## Related project memory`), a whole `### Title (key) [vN, date]` note header, or an unclosed ``` code fence that swallows the notes after it: the neutraliser only knows frames. The closing fence bounds the block, but forged structure inside it is still readable as structure.
- Everything `neutraliseLoomFrames` itself lists as STILL OPEN (multi-code-point confusables and so on). `[Pasted text #` placeholders are added by card a4e7b72f; once that lands, every source above inherits it (a test then pins a forged placeholder in a memory note).
- Companion inbound text and the companion's `session_message` path (row 10 note, row 17).

## Do not

- Do not copy `neutraliseLoomFrames`; import it from `sessions/current-plan.ts`. A second regex drifts from the confusable table.
- Do not call the raw neutraliser on relayed text. The submit strip (`pty/host.ts`) of ESC/C0/C1 runs AFTER every relay composer, so `[\x1bloom:x]` or `[\u0085/loom:x]` neutralised unstripped is rejoined into a live frame. `neutraliseLoomFrames` now strips first (card `d1d876f7`, `docs/decisions/d1d876f7-strip-control-chars-before-neutralising.md`); the unstripped matcher is no longer exported.
- Do not neutralise Loom's own frame prefix, only the relayed body, or the strip, dedupe and peer-frame matching stops working.
- Do not neutralise a manager's direct instruction to its own worker (kickoff, nudge, `worker_message`, `worker_redirect`): that party already controls the reader and the instruction legitimately carries frames.
- Do not neutralise `worker_report`'s `warning` as a whole: it carries Loom's own `[loom:undeliverable-direction]` frame. Neutralise its worker-authored parts (the file list) where they are interpolated.
- Do not edit stored memory notes to neutralise them; render time only (decision 7c74acd8).
- Do not spread a content-sized array into `Math.max` (`Math.max(0, ...runs)`): it throws RangeError on a large body. Use a loop.

Tests: `packages/daemon/test/frame-neutralisation-composers.mjs` (rows 1, 2, 6, 14, 15, 16, the large-body event-trigger case and the non-ASCII control), `frame-neutralisation-handoffs.mjs` (rows 3, 4, 5 and an end-to-end memory note), `frame-neutralisation-relays.mjs` (rows 11, 12, 13), `frame-neutralisation-lead-sites.mjs` (rows 12's file list, 22-26). Each source has a frame-free control (verbatim, per the invisible-character note above).
