# 700606f3 — the project-memory digest in a Rust fresh-start kickoff

Scope: the digest a fresh `claude` start carries after the agent's prompt and the plan block, its stamp on the session row, and the relayed-text rules of a note (deferred item 353309a8, from 53ac8b8c). TS (this repo's reference copy): `sessions/project-memory-recall.ts` (`composeProjectMemoryDigest` :510, `framedProjectMemory` :718, `retrieveProjectMemoryForKickoff` :916), `project-memory-annotations.ts`, `project-memory-request-links.ts`, `project-memory-path-tokens.ts`, `stampProjectMemoryDigest` (`sessions/service.ts` :3407). The retrieval is called from `startNew` :4628 and `startManager` :4771; the stamp from `startNew` :4640 and `startManager` :4775. Code: `crates/loom-contract/src/project_memory/` (pure: notes, packing, recall query, glob, frame), `crates/loom/src/project_memory.rs` (the reads, the live Request annotations, the retrieval stamp), `resume/fresh_prompt.rs` and `resume/fresh.rs` (the wiring). Evidence: `judge/runs/700606f3/`. Goldens and their derivation: `crates/loom-contract/src/project_memory/golden/`.

## Placement

The digest is the LAST block: agent prompt, then the plan block, then the digest, each after a `---` rule (`start_prompt::compose_start_prompt`, decision eae46e99). The kickoff text that drives the related-tier query is the agent's own startup prompt (`startNew`'s `opts.kickoffPrompt ?? startupPrompt`; a fresh start has no `kickoffPrompt`).

## Intentional behaviour changes

1. **Relayed-text neutralisation (53ac8b8c, item 353309a8).** A note's key at every place it is rendered (a no-op for a key of the write path's charset), its title (collapsed to one line first), body (after the lead or floor-rule cut, BEFORE sizing), each annotation line and a dropped entry's title (after its 60-unit cut) go through `neutralise_relayed`. The stored note is never edited. TS emits them raw.
2. **A closing `[/loom:project-memory]` fence** ends the framed digest; the opening tag is Loom's own and stays live. TS has no closing fence.
3. A dropped entry's title cut never splits a surrogate pair (TS can leave a lone surrogate); a title that strips to nothing falls back to the key.
4. **Order and rollback are PARITY, not a change.** After the refusals and the row insert the row is flipped live, then the recall (which marks the notes that went in as retrieved), then the stamp (`startNew` :4581, :4628, :4640; `startManager` :4735, :4771, :4775), inside the failed-spawn rollback: a memory read or a stamp write that fails leaves an `exited` row with `lastError` and no spawn. A start refused for a second live manager or a barred project touches no note. The one difference: the stamp hashes the pool read for the digest, where TS reads it a second time.
5. Daemon-log lines are `tracing` events carrying the same fields; the severity split (error for a never-drop drop and for a cited floor key, warn otherwise) is unchanged.

## Verdicts on the TS records

| Record | Verdict |
|---|---|
| 2fd9abf9 (zero metered tokens, two delivery points, platform/auditor gap) | KEEP. `estimate_tokens` is bytes/4. The gap stays: only the fresh start of a manager, plain or profile-derived session carries the digest here. |
| e6d270b3, ea5fb00a (live Request annotation, control bytes) | KEEP. Fail-visible on an unknown id, project-scoped, control bytes stripped from the id; the store already rejects them at write. |
| 7c74acd8 (lead cut, floor rule, task-relevance query, stopwords) | KEEP, including "never put the stopword filter in the shared tokenizer" (`is_word_char` is shared, the stopwords are not). |
| 15503722, 738568b6, fddd58ef, 6def8bf4 (floor alarm, probed reserve, related-drop notice, LRU rotation) | KEEP. |
| aeec1880 (trigger glob) | KEEP. A never-drop note bypasses its trigger; a gated-out note stays reachable by the full-text query. |
| 57a91801 (expiry) | KEEP, in SQL and again defensively in the composer. |
| ea648f89 (resume-time dedup by digest) | KEEP, not ported here: this card writes the fresh-start stamp only. |
| TS `renderOpts.truncateLongNotes` | OBSOLETE: a test-only seam nothing in production passed. |
| TS comment-only cards 71192d47, 3b4e5dd4, 926e4ac8, b4c4699e, 91709c32 | KEEP as behaviour (cited-key lines, citation priority, titled drop lines, uncapped drop list, measured alarm); no record exists. |

## Named gaps

- Other callers of the TS retrieval are not wired: a worker spawn (`taskTitle`), resume (with its dedup gate), fork, and manager/worker recycle. `recall_for_kickoff` already takes the task title for them.
- The write-time floor and rest tier status of `memory_write` (`computeFloorTierStatus`, `computeRestTierStatus`) belong to the `memory_write` tool port.
- `locale_compare` reproduces ICU's order for the characters of an ISO timestamp and a memory key only; any other character compares by code point after them.
- **Expiry deviation (card 2c5d1ee5):** the composer reads `expiresAt` with the contract's ISO parser, not V8's `Date.parse`, and the store's SQL compares strings. The reference's write only checks that `Date.parse` accepts the value, so a legacy V8 form (not ISO) can be judged differently here.
- A trigger glob is matched by backtracking, as the TS regex is: a pathological glob over a long token is slow in both.

## Do not

- Do not render a note's title, body, annotation or a dropped entry's title without `neutralise_relayed`, and do not neutralise before the cut or after the sizing: the cut and the size are of the text that is delivered.
- Do not escape `PROJECT_MEMORY_TAG` or `PROJECT_MEMORY_CLOSE`: the session reads them as Loom's own frame.
- Do not edit a stored note to make it safe; the digest is the only place the text is changed.
- Do not stamp the pool from rendered text: the rotation reorders and truncates it after every delivery (decision ea648f89).
- Do not edit `golden.json` by hand; regenerate it with `gen.mjs` from the reference build.
