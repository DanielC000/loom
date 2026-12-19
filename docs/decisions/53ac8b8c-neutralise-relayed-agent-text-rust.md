# 53ac8b8c: relayed agent text goes through one strip-then-neutralise entry point

Rust sibling of primary record `0e5d61e1` (landed main `e297b6b45`, read from primary until a reference sync carries it). The neutraliser is 14015517's.

## Principle (trust direction)

Neutralise free text whose AUTHOR is a subordinate or peer of the reader's frame authority, or that relays such text. KEEP a superior's direct instruction to its own subordinate: that party already controls the reader. Escape the BODY only, never Loom's own frame prefix, because the strip, dedupe and peer-frame matching (`is_peer_frame`, the `[loom:from-manager · …]` regexes) and the agents' own parsing match it.

## What this card builds

- `loom_contract::current_plan::neutralise_relayed(text)` = `neutralise_loom_frames(strip_control_chars(text))`. It is the only public way to neutralise. `neutralise_loom_frames` is now private to `current_plan`, so its PRECONDITION (input already stripped of C0/C1) holds structurally: a caller cannot forget the strip. `assemble_block` keeps the inner function because its cap must sit between the strip and the neutralise.
- The one site that exists in Rust: the wake note in `[loom:wake]` (`crates/loom/src/wake.rs` `framed_note`). TS: `framedNote` in `orchestration/wake.ts`.
- No cap in the shared function (TS parity, a cap would silently truncate relayed text). Caps belong to each producer's own card.
- Idempotent: a text neutralised twice is unchanged, so a carried or re-framed text is safe.

## Inventory (primary 0e5d61e1 rows) → Rust site today → owner

| Rows | Source | Rust today | Owner of the obligation |
|---|---|---|---|
| 14 | `[loom:wake]` note | exists, DONE here | this card |
| 14 | `[loom:reminder]` (companion route) | none (a routed wake is never claimed) | `87e19572` (deferred item) |
| 1, 2 | project-memory digest, annotations, closing `[/loom:project-memory]` fence | `loom-contract::project_memory`, DONE by `700606f3` for a fresh start | `700606f3` |
| 4, 5 | manager `[loom:continuation]`, `recycle_reattempt` handoff | none | `587f6103` (deferred item) |
| 3, 22 | worker `[loom:handoff]`, Platform Lead continuation | none | `eb71bc84` (new) |
| 6, 11, 12 | `worker_revive` kickoff, `notify_lead` (body and agent name), auditor suggestion, `worker_report` and the unanchored file list | none | `0c394753` (new) |
| 13 | `peer_message` body | send path none; the boot re-carry exists and is untouched | `de013ec9` (new) |
| 15, 16, 26 | `[loom:trigger]` block (with the loop-sized fence), idle-watcher titles, `[loom:answered-stuck]`, question-answered nudge | none | `7473c38b` (new) |
| 23, 24, 25 | `[loom:escalation]` title, `[loom:daemon-restarted]` reason, `[loom:adopted-workers]` titles | the restart nudges exist but carry no requester reason | `fa651145` (new) |
| 10-note, 17 | companion inbound, heartbeat, `session_message` companion framing | none | `87e19572` (deferred item) |
| 7-10, 18-21 | superior's direct instruction, webhook DATA envelope, human composer, resume-doc notes, plan | kept or already covered | none |

## Verdicts on the TS decisions

- 0e5d61e1 principle and the per-row table: KEEP (carried above).
- 0e5d61e1 "import, never copy `neutraliseLoomFrames`": KEEP (one function, now enforced by visibility).
- 0e5d61e1 `Math.max(0, ...runs)` fence note: KEEP as an obligation on `7473c38b` (a loop, not a spread). It has no Rust form (no spread), the length obligation is what matters.
- 0e5d61e1 "neutralise at render time, never edit stored notes" (7c74acd8): KEEP, on `dc73ad7a`.
- 0e5d61e1 row 13 "after the growing-resend prefix match": KEEP, on `de013ec9`. The boot re-carry here is byte-for-byte on purpose: the body was neutralised at send.
- The TS tests' "byte-identical means identical for text without invisible/format characters": KEEP; pinned here by the VS16/ZWJ tests.
- No TS decision is OBSOLETE.

## Divergences from TS

One, INTENTIONAL and STRICTER than TS: Rust strips control characters BEFORE it neutralises. TS calls `neutraliseLoomFrames(w.note)` with no strip first (`orchestration/wake.ts:288`); its only strip runs at submit, AFTER the neutralisation: the claude `submit()` (`pty/host.ts:13834`, `submit()` starts at :13826, at e297b6b45), which is where a wake note goes; `submitCodex` has its own strip at :8771, not the wake path, so in TS `[\x1bloom:x]` comes out as a LIVE `[loom:x]`. Rust closes that hole; primary card `d1d876f7` fixes TS to strip first, and parity follows once it lands. The `neutralise_loom_frames` precondition (input already stripped) is why the order matters.

## Residuals

- A note body can still forge markdown structure (a `## ` section line, a `### Title (key)` header, an unclosed code fence) once the digest exists; the neutraliser only knows frames.
- Everything 14015517 lists as still open (multi-code-point confusables).
- Memory: the neutraliser holds a `Vec<char>` of the text, one of the projection and one `usize` origin per projected char, about 20 B per char at peak. Unbounded text is only bounded by its producer.
- Not covered by the tests here: the production delivery of the wake nudge (`nudge::DurableNudges`, card `8d661ee4`, replaced the `RecordOnlyNudges` stand-in; `nudge::RecordOnly` is the test sink).

## Do not

- Do not reorder Rust back to TS's current order (neutralise, then strip): that makes an ESC-hidden frame live.
- Do not re-widen `neutralise_loom_frames` past `pub(super)`; a `pub use` re-export of it is a compile error (E0364) on purpose. A new caller goes through `neutralise_relayed`, or a deliberate strip-first API with its own review. Greps run before narrowing (whole worktree, `*.rs`, `*.toml`, `*.md`, excluding `node_modules` and `target`): the only users were inside `crates/loom-contract/src/current_plan*` and the 14015517 and eae46e99 records; no other crate or `xtask` called it.
- Do not neutralise Loom's own frame prefix, or a superior's direct instruction to its own subordinate.
- Do not neutralise a mixed text (a message that carries both a Loom frame and author text) as a whole; neutralise the author part where it is interpolated.
- Do not cap inside the shared function.
- Do not neutralise the boot re-carry of a stored peer message.
