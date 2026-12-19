# 9ef08537 — an unwrapped, forward-escaped echo of `intended` is benign

## Narrative

`aeb62a82` (after `691d02e1`) recognises the CLI's escape of a literal `<pasted_content`/`</pasted_content` occurrence by forward-escaping `intended` and comparing it to the INNER of the engine's `<pasted_content id=…>` wrap. That comparison is reachable only through `PASTED_CONTENT_WRAP_RE`.

One observation (a Platform Lead cross-project message, 535 chars, the literal open tag twice) was reported +2 chars, diverging mid-body, classed UNRECOGNIZED. +2 for two occurrences means the escape arrived with NO wrap framing (a wrapped report would also carry the ~58-char framing). A fake-pty A/B reproduced exactly that shape (`lenDelta=2`, `fallback-unrecognized`, `unmatched-longer`) for an unwrapped escaped report, while the wrapped escaped report was already benign.

This card adds `isRecognizedEscapedPastedContentTagReport`: `reported === escapeNestedPastedContentTag(candidate)` for `candidate` in `intended` and `intended.trimEnd()` (the same two forms `isRecognizedPastedContentWrap` takes), and only when the escape changed the text. It is a suppress-only flag next to `isChunkSeamFormFeed`. `giveUpSignatureMatches` gains a fourth arm (whole reported text against the entry's precomputed `escapedSig`) because a harness probe showed an unwrapped escaped late confirmation did NOT purge the requeued duplicate (raw echo did).

**UNVERIFIED:** that the real engine emits this escape WITHOUT the paste wrap. It is inferred from the single +2 observation; no real log or transcript was read. The recogniser is safe regardless: it is exact equality to a deterministic transform of what Loom wrote, so no content loss can be hidden behind it, and if the engine never emits the shape it simply never fires.

## Do not

- Do not widen past exact equality to `escapeNestedPastedContentTag(intended | intended.trimEnd())`: no partial escape, no one-char tolerance, no general fuzzy matching (`7c1487c8`, `aeb62a82`).
- Do not add a reverse (unescape-the-echo) comparison; the forward escape is the only transform (`aeb62a82`).
- Do not give this recogniser its own trim rule; it mirrors `isRecognizedPastedContentWrap`'s two forms so the two arms cannot diverge.
- Do not read this record as evidence the engine emits the unwrapped escape; it is unverified.
- Do not let the fourth `giveUpSignatureMatches` arm run without the call site's `escapedSig` being REQUIRED and precomputed (`aeb62a82`).
